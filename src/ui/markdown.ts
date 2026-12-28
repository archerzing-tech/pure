// src/ui/markdown.ts
// Assistant message renderer: Markdown → HTML with syntax highlighting (hljs),
// inline Mermaid diagrams, and inline PlantUML diagrams (rendered locally by
// src/ui/plantumlDiagram.ts — no plantuml.com request, works offline). Called
// once per assistant bubble on stream completion (see src/ui/chat.ts:Completed)
// and on session restore (src/ui/main.ts).
// Streaming UX: keep raw textContent during token-by-token streaming; only
// parse + render when the assistant message is fully complete. This avoids
// partial-code-block flicker and mermaid.parse errors on incomplete input.

import { Marked, Renderer } from 'marked';
import DOMPurify from 'dompurify';
import { isTauriRuntime, loadTauriCore } from '../shared/tauri';
import { t } from '../shared/i18n';
import { stripAnsi } from '../shared/ansi';
import { showToast } from '../shared/toast';
import { linkifyPaths } from './pathLink';
import { repairJsonSource, repairMermaidSource, repairSvgSource } from '../shared/parseRepair';
import hljs from 'highlight.js/lib/core';
import 'highlight.js/styles/atom-one-light.css';
import { stripToolCallXml } from './markdownCore';
import { renderPaintInto, renderPaintToBlob, paintCanvasToDataUrl, parsePaintSource } from './paintCanvas';
import { registerCustomCards, type CustomCardInput } from '../shared/presentationLibrary';
import { recordFormValidation } from '../shared/formValidationFeedback';
import { injectPreviewAssetLoader } from '../shared/previewAssets';
import { assetUrlFor } from './assetUrl';
import { isLottieSource, mountLottieNodes } from './lottiePlayer';
import { issuePreviewCardToken } from './previewAssetBridge';
import { richPresentationEnabled } from '../shared/presentationPack';
export { assetUrlFor };
export { stripToolCallXml } from './markdownCore';

// ── Languages registered for hljs (tree-shaken subset) ──
// Importing `highlight.js` (the default entry) drags in ~190 language grammars
// at ~9.1MB unpacked. Pulling `lib/core` avoids that and we register only the
// grammars users actually need for a coding-agent UI. Each grammar is 5–30KB
// minified; this set is ~150–300KB total instead of ~9MB.

import bash from 'highlight.js/lib/languages/bash';
import c from 'highlight.js/lib/languages/c';
import cpp from 'highlight.js/lib/languages/cpp';
import css from 'highlight.js/lib/languages/css';
import go from 'highlight.js/lib/languages/go';
import java from 'highlight.js/lib/languages/java';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import markdown from 'highlight.js/lib/languages/markdown';
import python from 'highlight.js/lib/languages/python';
import rust from 'highlight.js/lib/languages/rust';
import sql from 'highlight.js/lib/languages/sql';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';

hljs.registerLanguage('bash', bash);
hljs.registerLanguage('c', c);
hljs.registerLanguage('cpp', cpp);
hljs.registerLanguage('css', css);
hljs.registerLanguage('go', go);
// `html` shares the XML grammar as a registered alias — same parser, different lang name.
hljs.registerLanguage('html', xml);
hljs.registerLanguage('java', java);
hljs.registerLanguage('javascript', javascript);
hljs.registerLanguage('json', json);
hljs.registerLanguage('markdown', markdown);
hljs.registerLanguage('python', python);
hljs.registerLanguage('rust', rust);
hljs.registerLanguage('sql', sql);
hljs.registerLanguage('typescript', typescript);
hljs.registerLanguage('xml', xml);
hljs.registerLanguage('yaml', yaml);

// Common short aliases used in markdown fenced code blocks.
hljs.registerAliases(['js', 'jsx'], { languageName: 'javascript' });
hljs.registerAliases(['ts', 'tsx'], { languageName: 'typescript' });
hljs.registerAliases(['py'],         { languageName: 'python' });
hljs.registerAliases(['rs'],         { languageName: 'rust' });
hljs.registerAliases(['sh', 'shell', 'zsh', 'console'], { languageName: 'bash' });
hljs.registerAliases(['md'],         { languageName: 'markdown' });
hljs.registerAliases(['htm'],        { languageName: 'html' });
hljs.registerAliases(['yml'],        { languageName: 'yaml' });

// ── Tiny HTML helpers (escape only what we cannot otherwise trust) ──

function attr(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Attribute-safe encoding for raw source we must recover later (puml `data-raw`).
// DOMPurify's SAFE_FOR_XML (default on) strips any attribute VALUE containing
// `-->` / `<!--` / `]>` — but PlantUML sequence diagrams use `-->` as edge
// syntax. encodeURIComponent emits no such sequences (nor spaces/quotes), so
// the sanitizer keeps the attribute; the render path decodes it back.
function encodeRawAttr(s: string): string {
  try {
    return encodeURIComponent(s);
  } catch {
    // Lone surrogates in the source would throw — store raw (rare; sanitize
    // may then strip the value, matching pre-DOMPurify behavior).
    return s;
  }
}

// Returns the lang token of a fenced code info-string (e.g. "ts foo bar" → "ts").
function langOf(infostring: string | undefined): string {
  return ((infostring ?? '').trim().split(/\s+/)[0] ?? '').toLowerCase();
}

function isDark(): boolean {
  return document.documentElement.getAttribute('data-theme') === 'dark';
}

const DIAGRAM_RENDER_TIMEOUT_MS = 15000;

export type DiagramKind = 'mermaid' | 'svg' | 'chart' | 'puml' | 'paint';
type DiagramState = 'loading' | 'preview' | 'error';
const diagramRenderVersions = new WeakMap<HTMLElement, number>();

// The repaired source behind each "已自动修复" badge, keyed by slot. Kept out
// of the DOM on purpose: DOMPurify strips data-* attribute values containing
// `-->` / `<!--` / `]>` (mermaid edge syntax), and the WeakMap entries GC with
// the slot, so a removed bubble never leaks the source text.
const repairedSources = new WeakMap<HTMLElement, string>();

function nextDiagramRenderVersion(slot: HTMLElement): number {
  const version = (diagramRenderVersions.get(slot) ?? 0) + 1;
  diagramRenderVersions.set(slot, version);
  return version;
}

function isCurrentDiagramRender(slot: HTMLElement, version: number): boolean {
  return diagramRenderVersions.get(slot) === version;
}

function diagramControls(): string {
  // Every image-display diagram (svg / chart / mermaid / puml) gets exactly one
  // action — 下载图片 (PNG export). Icon-only button; the label lives in the
  // title/aria-label so the floating pill stays a compact square. No source
  // view, no view toggle.
  return `<div class="diagram-toolbar" role="group" aria-label="${attr(t('diagram.viewControls'))}">` +
    `<button type="button" class="diagram-download-btn" title="${attr(t('diagram.download'))}" aria-label="${attr(t('diagram.download'))}">` +
    `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>` +
    `</button>` +
    `</div>`;
}

function diagramLoading(): string {
  return `<div class="diagram-loading" role="status" aria-live="polite" aria-label="${attr(t('diagram.loading'))}">` +
    `<span class="diagram-loading-visual" aria-hidden="true">` +
    `<span class="loading-sun">${'<i></i>'.repeat(12)}</span>` +
    `</span>` +
    `<span class="diagram-loading-label">${esc(t('diagram.loading'))}</span>` +
    `</div>`;
}

export function diagramSlot(kind: DiagramKind, source: string, preview: string): string {
  return `<div class="diagram-slot ${kind}-slot" data-diagram-kind="${kind}" data-state="loading" aria-busy="true" data-view="preview" data-raw="${attr(encodeRawAttr(source))}">` +
    diagramControls() + diagramLoading() +
    `<div class="diagram-preview ${kind}-target">${preview}</div>` +
    `<pre class="diagram-source ${kind}-source"><code class="hljs language-${kind}">${esc(source)}</code></pre>` +
    `<div class="diagram-error" role="alert"></div>` +
    `</div>`;
}

function svgSourcesHtml(sources: string[]): string {
  const slots = sources.map((source) => diagramSlot('svg', source, '')).join('');
  return sources.length > 1 ? `<div class="svg-gallery">${slots}</div>` : slots;
}

/** ```ascii fence: the block IS the picture - render the source verbatim in a
 *  quiet monospace frame. No parsing, no hydration, no error state: an ASCII
 *  wireframe cannot fail to render, so the frame carries no toolbar and no
 *  fallback (the card's textFallback='text' is here the full behavior, not a
 *  degradation). stream=false (math 同款保真): during streaming the block
 *  shows as a plain code block - a half ASCII diagram reads fine as code, and
 *  stripUnterminatedSlotFences leaves it alone because slotFenceLang is false
 *  for this route (half fence keeps its content instead of being truncated). */
function asciiFrame(source: string): string {
  return `<div class="ascii-frame"><pre class="ascii-frame-body"><code>${esc(source)}</code></pre></div>`;
}

// ── Fence route registry (刀 2 渲染器注册化, docs/presentation-capability-library.md) ──
// 围栏分流的唯一注册点：加新视觉形式 = 在这里加一条 route + 在
// presentationLibrary.ts 加一张带 fence 字段的卡，双向同源由测试锁死
// （src/ui/__tests__/fenceRegistry.test.ts）。此前分散在两处围栏分流
// （renderer.code / streamRenderer.code）、slotFenceLang 九类清单、
// normalizeMapFence 正则、kick/retry 两处 kind 分发——全部改查这张表。

/** 一条围栏路由：哪些 tag 归哪个视觉形式、slot 怎么构造、流式期是否同路。 */
interface FenceRoute {
  /** 识别的全部围栏 tag（小写，含别名）。与卡的 `fence` 字段同源。 */
  tags: string[];
  /** 视觉形式 id；DiagramKind 的会挂 `.diagram-slot`，map/math/html/ascii 各走独立通道。 */
  kind: DiagramKind | 'map' | 'math' | 'html' | 'ascii';
  /** slot 构造（完成渲染与流式共用同一条——slot 栏在流式期就要挂载）。 */
  build: (source: string) => string;
  /** 流式期间是否同路。math=false 保真：流式期间按普通代码渲染（无图卡、
   *  无 hydration），完成渲染才转 Katex——与历史行为逐字节一致。 */
  stream: boolean;
}

export const FENCE_ROUTES: readonly FenceRoute[] = [
  { tags: ['mermaid'], kind: 'mermaid', build: (s) => diagramSlot('mermaid', s, ''), stream: true },
  // Rendered locally (src/ui/plantumlDiagram.ts) into `.puml-target` — no
  // plantuml.com URL, no image, so the diagram still appears with no network.
  { tags: ['puml', 'plantuml'], kind: 'puml', build: (s) => diagramSlot('puml', s, ''), stream: true },
  { tags: ['svg'], kind: 'svg', build: (s) => svgSourcesHtml(splitTopLevelSvgSources(s)), stream: true },
  { tags: ['chart', 'charts'], kind: 'chart', build: (s) => diagramSlot('chart', s, ''), stream: true },
  { tags: ['map', 'leaflet'], kind: 'map', build: mapSlot, stream: true },
  // Static geometric illustration (architecture sketch, schematic, icon) —
  // one JSON object rendered by pure's own canvas renderer.
  { tags: ['paint'], kind: 'paint', build: (s) => diagramSlot('paint', s, ''), stream: true },
  // ```math fences: models habitually wrap multi-line formulas this way —
  // render the whole body as one display formula instead of a code block.
  { tags: ['math', 'latex', 'tex'], kind: 'math', build: (s) => renderKatex(s, true), stream: false },
  // W4-3 呈现逃生舱：枚举 DSL 全部表达不了的可视化，模型直出 HTML/JS。
  // iframe 在 hydration 时才造（DOMPurify 会剥模板里的 iframe），宿主文档
  // 的 CSP script-src 管不到 asset:// 子文档——源码经 save_artifact('card')
  // 落盘后以 asset:// 加载，任意 JS 可跑。
  { tags: ['html'], kind: 'html', build: htmlCardSlot, stream: true },
  // ASCII wireframe (console-style box-drawing): the source itself is the
  // picture - a static monospace frame, no renderer, cannot fail. Per-form
  // contract lives on the ascii presentation card.
  { tags: ['ascii'], kind: 'ascii', build: (s) => asciiFrame(s), stream: false },
];

/** 围栏 tag → 路由。tag 一律小写比较（langOf 已归一）。静态表查不到时落
 *  运行时自定义路由（刀 3：自定义卡的 fence tag 挂 base 通道）。 */
export function routeOf(lang: string): FenceRoute | undefined {
  const l = (lang ?? '').trim().split(/\s+/)[0] ?? '';
  const route = FENCE_ROUTES.find((entry) => entry.tags.includes(l));
  if (route) return route;
  return customFenceRoutes.find((entry) => entry.tags.includes(l));
}

/** 刀 3 运行时自定义路由：把自定义卡的新 fence tag 挂到 base kind 的通道上
 *  （kind/build/stream 全部复用静态表——零新渲染器）。slotFenceLang/
 *  normalizeMapFence/routeOf 都查它，半截围栏截断口径与容器归一对自定义
 *  tag 一视同仁。 */
let customFenceRoutes: FenceRoute[] = [];

/** 把自定义卡（带新 fence tag 的）注册进围栏路由。幂等短路：cards 引用与
 *  上次相同（或序列化相同）时直接返回。 */
let lastCustomCardsKey = '';
export function registerCustomFenceRoutes(cards: readonly { id: string; base: string; fence?: readonly string[] }[]): void {
  const usable = (cards ?? []).filter((card) => card.fence && card.fence.length > 0);
  const key = JSON.stringify(usable.map((card) => [card.id, card.base, card.fence]));
  if (key === lastCustomCardsKey) return;
  lastCustomCardsKey = key;
  customFenceRoutes = usable.flatMap((card) => {
    const baseRoute = FENCE_ROUTES.find((entry) => entry.kind === card.base);
    if (!baseRoute) return []; // base 必须是内置围栏形式（shared 层已校验；防御性跳过）
    return card.fence!.map((tag) => ({ tags: [tag], kind: baseRoute.kind, build: baseRoute.build, stream: baseRoute.stream }));
  });
}

/** 测试/重置用：清空运行时自定义路由。 */
export function resetCustomFenceRoutes(): void {
  customFenceRoutes = [];
  lastCustomCardsKey = '';
}

/** 刀 3 接线入口：config.json 的 presentationCards → 表现库注册 + 围栏路由
 *  注册，一次调用两处生效（presentation_guide 可拉 + 自定义围栏走 base 管
 *  线）。短路：与上次同配置时零开销——挂在每回合活检后也无热路径代价。
 *  调用点：main.ts 启动（initConfigFile 后）+ chat.ts 回合边界活检后。 */
let lastSyncKey = '';
export function syncPresentationCardsFromConfig(cards: readonly CustomCardInput[] | undefined): void {
  const key = JSON.stringify(cards ?? []);
  if (key === lastSyncKey) return;
  lastSyncKey = key;
  registerCustomCards(cards ?? []);
  registerCustomFenceRoutes(cards ?? []);
}

/** DiagramKind 渲染管线：hydration kick 与失败重试共用同一条 render+bind。 */
const KIND_PIPELINE: Record<DiagramKind, {
  render: (container: HTMLElement) => Promise<unknown>;
  bind: (container: HTMLElement) => void;
}> = {
  mermaid: { render: renderMermaidNodes, bind: bindMermaidPopup },
  svg: { render: renderSvgNodes, bind: bindVectorPopup },
  chart: { render: renderChartNodes, bind: bindVectorPopup },
  paint: { render: renderPaintNodes, bind: bindPaintPopup },
  puml: { render: renderPumlNodes, bind: bindVectorPopup },
};

export const renderer = new Renderer();

/** 聊天里长代码块的折叠阈值（2026-11-16 用户判例：原型工程生成后整屏滚动
 *  源码，体验极差）。生成代码该落盘、该在产物卡/工具行看；对话里超过这个
 *  体量的代码块只留一句可展开的摘要，默认不铺满主界面。阈值按行数或字节任一
 *  命中——压成一行的巨型 JSON/HTML 同样要折叠。 */
export const CODE_FOLD_MIN_LINES = 20;
export const CODE_FOLD_MIN_CHARS = 1200;

/**
 * 每气泡累计代码预算（2026-11-17 判例刀）：单块阈值挡不住「很多个边界块拼
 * 成代码看板」——真机原型会话一条气泡 9 个块共 203 行，单块折叠收走 5 块、
 * 4 块裸奔，看板效应照旧（用户复诉「不是分层处理了吗」）。完成态渲染末段
 * 扫 pre>code：累计展开行数超过预算后，其余块一律收进折叠壳（壳本身可
 * 展开，不丢内容）。流式期不做——用户看着代码流出是「正在工作」的信号，
 * 完成态统一收拢（v4.8.7 定调：完成态是最终形态）。
 */
export const BUBBLE_CODE_FOLD_LINES = 40;

function codeLineCount(code: string): number {
  if (!code) return 0;
  let lines = 1;
  for (let i = 0; i < code.length; i++) if (code.charCodeAt(i) === 10) lines++;
  return lines;
}

/** 长代码块折叠外壳：头部一行「语言 · N 行 · 展开全部」，正文默认限高，
 *  点开展开/收起。渲染器层实现（不是完成态后处理），流式与完成态同形。 */
function foldableCodeBlock(code: string, lang: string): string {
  const lines = codeLineCount(code);
  const collapsed = lines >= CODE_FOLD_MIN_LINES || code.length >= CODE_FOLD_MIN_CHARS;
  const escaped = esc(code);
  const codeAttrs = lang ? ` class="language-${attr(lang)}"` : '';
  const pre = `<pre><code${codeAttrs}>${escaped}</code></pre>`;
  if (!collapsed) return pre;
  const expandLabel = t('code.fold.expand', '展开全部');
  return (
    `<div class="code-fold" data-code-lines="${lines}">` +
    `<div class="code-fold-head">` +
    `<span class="code-fold-lang">${esc(lang || t('code.fold.code', '代码'))}</span>` +
    `<span class="code-fold-count">${lines} ${t('code.fold.lines', '行')}</span>` +
    `<button type="button" class="code-fold-toggle" aria-expanded="false">${expandLabel}</button>` +
    `</div>` +
    `<div class="code-fold-body">${pre}</div>` +
    `</div>`
  );
}

// 折叠开关：文档级委托一次（流式每拍重建节点也不丢事件）。只切本块的状态，
// 不改内容——代码始终在 DOM 里，复制/保存/高亮按钮照常工作。
if (typeof document !== 'undefined') {
  document.addEventListener('click', (event) => {
    const target = event.target as Element | null;
    const toggle = target?.closest?.('.code-fold-toggle');
    if (!toggle) return;
    const fold = toggle.closest('.code-fold');
    if (!fold) return;
    const expanded = fold.classList.toggle('expanded');
    toggle.setAttribute('aria-expanded', String(expanded));
    toggle.textContent = expanded
      ? t('code.fold.collapse', '收起')
      : t('code.fold.expand', '展开全部');
  });
}

/** 把已挂载的 pre 包进折叠壳（foldCodeSweep 的 DOM 侧形态——字符串侧形态
 *  是 foldableCodeBlock，两者产出同一结构、同一委托开关）。 */
function wrapPreAsFold(pre: HTMLElement): void {
  const code = pre.querySelector('code');
  const text = code?.textContent ?? '';
  const lines = text.split('\n').length;
  const lang = /language-([\w-]+)/.exec(code?.className ?? '')?.[1] ?? '';
  const fold = document.createElement('div');
  fold.className = 'code-fold';
  fold.setAttribute('data-code-lines', String(lines));
  const head = document.createElement('div');
  head.className = 'code-fold-head';
  const langEl = document.createElement('span');
  langEl.className = 'code-fold-lang';
  langEl.textContent = lang || t('code.fold.code', '代码');
  const countEl = document.createElement('span');
  countEl.className = 'code-fold-count';
  countEl.textContent = `${lines} ${t('code.fold.lines', '行')}`;
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'code-fold-toggle';
  toggle.setAttribute('aria-expanded', 'false');
  toggle.textContent = t('code.fold.expand', '展开全部');
  head.append(langEl, countEl, toggle);
  const body = document.createElement('div');
  body.className = 'code-fold-body';
  pre.replaceWith(fold);
  body.appendChild(pre);
  fold.append(head, body);
}

/** 每气泡累计代码预算的执行面（foldCodeSweep）：按文档序扫 pre>code，跳过
 *  已折叠块与各 slot 的源码视图（map/html/diagram 的 data 视图不是普通代码
 *  块），累计展开行数超预算后其余块收壳。 */
function foldCodeSweep(container: HTMLElement): void {
  let total = 0;
  for (const code of Array.from(container.querySelectorAll('pre > code'))) {
    const pre = code.parentElement;
    if (!pre || pre.closest('.code-fold')) continue;
    if (pre.closest('.html-slot, .map-slot, .diagram-slot')) continue;
    const text = code.textContent ?? '';
    const lines = text.split('\n').length;
    if (total >= BUBBLE_CODE_FOLD_LINES) {
      wrapPreAsFold(pre);
      continue;
    }
    total += lines;
  }
}

// marked 18.x: renderer methods receive a single token object — we destructure.
renderer.code = (token: { text: string; lang?: string }): string => {
  const code: string = token.text;
  const lang: string = langOf(token.lang);

  const route = routeOf(lang);
  if (route) return route.build(code);

  // Other code blocks: emit <pre><code>; hljs tags inside after parse. The code
  // must be HTML-escaped here — marked hands us the raw source, and inserting it
  // unescaped would let `<<` sequences (generics, HTML samples, `<<img onerror>`) be
  // parsed as real markup instead of displayed text. hljs later re-reads
  // textContent and emits its own escaped highlights, so escaping up front is
  // safe and lossless.
  return foldableCodeBlock(code, lang);
};

/**
 * Accept map fences written as either a fenced code block (```map … ```) or a
 * `:::map … :::` container. Some clients (notably Windows setups) emit the
 * container form; rewrite any *closed* `:::map` / `:::leaflet` container into the
 * fenced form so the rest of the pipeline — which only treats map-route code
 * blocks as maps — renders it identically. Unclosed streaming fragments are
 * left untouched until the closing `:::` arrives, matching ``` fence behavior.
 */
// [活锁刀 A · 2026-11-13] 压测现场：81k 流式期间 webview sample 15/2033 样本
// 在 Yarr::Interpreter 回溯——normalizeMapFence 流式每 tick 被 diffStreaming
// 调（3864），旧实现每次调用 new RegExp + 对 32K 视图全文 replace（无 ':::'
// 也扫到尾，惰性 [\s\S]*? 配合 backtracking 构成回溯燃料）。两刀：
// ① pattern 模块级缓存，mapTags 集合变化才重建（FENCE_ROUTES 静态 +
// customFenceRoutes 运行时增删，用 join 串做指纹）；② 无 ':::' 直接短路。
// replace 与 g 标志正则配合时 lastIndex 每次被重置为 0，缓存对象可安全复用。
let mapFencePattern: RegExp | null = null;
let mapFencePatternKey = '';

function getMapFencePattern(): RegExp {
  const mapTags = [...FENCE_ROUTES, ...customFenceRoutes]
    .filter((route) => route.kind === 'map')
    .flatMap((route) => route.tags);
  const key = mapTags.join('|');
  if (!mapFencePattern || mapFencePatternKey !== key) {
    mapFencePatternKey = key;
    mapFencePattern = new RegExp(`(^|\\n)([ \\t]*):::[ \\t]*(${key})\\b[^\\n]*\\n([\\s\\S]*?)\\n[ \\t]*:::[ \\t]*(?=\\n|$)`, 'gi');
  }
  return mapFencePattern;
}

export function normalizeMapFence(src: string): string {
  // 压测场景（无容器 fence 的普通流式输出）成本归零：一次 includes 了事。
  if (!src.includes(':::')) return src;
  return src.replace(
    getMapFencePattern(),
    (_match, lead: string, indent: string, lang: string, body: string) =>
      `${lead}${indent}\`\`\`${lang.toLowerCase()}\n${body}\n${indent}\`\`\``,
  );
}

// CJK 字符判定：中文/日文/韩文常用字块（含假名与谚文），用于「标记后紧跟
// CJK 字符才补空格」的闸门——ASCII 标题/列表仍保持原样，避免误伤 `#hashtag`、
// `1.5`、`*emphasis*` 等合法写法。
const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

/**
 * 显示层归一化：把中文模型常写出的无空格块标记（`##标题`、`-项目`、`1.项目`）
 * 在标记与内容之间补一个空格，使 marked/CommonMark 能识别为标题/列表，而不是
 * 把 `##`/`-` 原样渲染成普通段落。
 *
 * 判据：仅当标记后紧跟 CJK 字符时才补空格（ASCII 后续保持原样）；代码围栏
 * （``` / ~~~）内部文本原样保留。纯函数、仅作用于显示文本，不改变模型上下文。
 */
export function normalizeCjkBlockMarkers(text: string): string {
  if (!text) return text;
  // 快速路径：不含 CJK 字符时原样返回，避免逐行 split 的开销。
  if (!CJK_CHAR_RE.test(text)) return text;
  const lines = text.split('\n');
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  const out: string[] = [];
  for (const line of lines) {
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
      }
      out.push(line);
      continue;
    }
    if (inFence) {
      out.push(line);
      continue;
    }
    let transformed = line;
    // 标题：#{1,6} 后紧跟非空白非 # 字符
    const h = /^( {0,3})(#{1,6})([^\s#])/.exec(transformed);
    if (h && CJK_CHAR_RE.test(h[3])) {
      transformed = transformed.replace(/^( {0,3})(#{1,6})([^\s#])/, '$1$2 $3');
    }
    // 无序列表：- * + 后紧跟非空白字符。'*' 可能是强调定界符：若本行存在
    // 闭合 '*'，跳过以免把 `*中文*` 这类强调拆成列表。
    const b = /^( {0,3})([-*+])([^\s])/.exec(transformed);
    if (b && CJK_CHAR_RE.test(b[3])) {
      const isEmphasis = b[2] === '*' && transformed.indexOf('*', transformed.indexOf('*') + 1) !== -1;
      if (!isEmphasis) {
        transformed = transformed.replace(/^( {0,3})([-*+])([^\s])/, '$1$2 $3');
      }
    }
    // 有序列表：1-9 位数字 + . 或 ) 后紧跟非空白字符
    const o = /^( {0,3})(\d{1,9})([.)])([^\s])/.exec(transformed);
    if (o && CJK_CHAR_RE.test(o[4])) {
      transformed = transformed.replace(/^( {0,3})(\d{1,9})([.)])([^\s])/, '$1$2$3 $4');
    }
    out.push(transformed);
  }
  return out.join('\n');
}

// 兼容别名：不同命名习惯的调用方/测试可按任一名取用。
export const normalizeCjkMarkdown = normalizeCjkBlockMarkers;
export const normalizeMarkdownCjk = normalizeCjkBlockMarkers;
export const normalizeCjkMarkdownMarkers = normalizeCjkBlockMarkers;
export const normalizeMarkdownCjkSpacing = normalizeCjkBlockMarkers;

/**
 * Settled-render tail hygiene. An interrupted turn can stop mid-fence: the
 * model was streaming a ```map payload when an interjection settled the turn,
 * and the persisted text ends INSIDE the fence. Parsing that half payload
 * through the map slot is a guaranteed parse failure — a visible error card
 * whose retry can never succeed (it re-parses the same broken raw; seen live
 * in the 骑行郑州 session, transcript entry with a lone opening fence).
 * Truncate the unterminated slot fence from its opening line: the data was
 * never complete, so there is nothing honest to render; the prose above it
 * survives, and replay/reopen get the same treatment because every settled
 * render funnels through renderMarkdown. Plain code fences stay untouched —
 * a half code block still renders fine as code.
 */
function stripUnterminatedSlotFences(text: string): string {
  const lines = text.split('\n');
  let open = -1;
  let marker = '';
  let info = '';
  for (let i = 0; i < lines.length; i++) {
    if (open === -1) {
      const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(lines[i]);
      if (!m) continue;
      // marked semantics: a ``` opening line whose info string contains a
      // backtick is a paragraph, not a fence.
      if (m[1][0] === '`' && (m[2] ?? '').includes('`')) continue;
      open = i;
      marker = m[1];
      info = m[2] ?? '';
    } else {
      // Closing line: same character, at least as long, no info string.
      const m = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(lines[i]);
      if (m && m[1][0] === marker[0] && m[1].length >= marker.length) {
        open = -1;
        marker = '';
        info = '';
      }
    }
  }
  // 口径与 slot 挂载同源：langOf(小写化首词) + slotFenceLang(九类 slot 栏)。
  if (open === -1 || !slotFenceLang(langOf(info))) return text;
  const kept = lines.slice(0, open).join('\n');
  // 整条消息只剩半截围栏时留一行真话，避免渲染出一只无声的空气泡。
  if (kept.trim() === '') return `*${t('map.truncatedInterrupted')}*`;
  return kept;
}

// Raw HTML in assistant output: render it as escaped text instead of live
// markup. Models sometimes emit stray <div>/<br>/<b> tags in prose or in
// "show me how this looks" examples; letting marked inject them unescaped would
// both corrupt the layout and open an injection path from model output into the
// DOM. Block-level HTML is shown as a distinct monospace block; inline tags
// (e.g. <br> inside a paragraph) are escaped back to literal text so they never
// break the surrounding line flow.
renderer.html = (token: { text: string; block?: boolean }): string => {
  const text = esc(token.text);
  return token.block ? `<p class="md-raw-html">${text}</p>` : text;
};


// Images (```![alt](src)```) are allowed through with a strict scheme allowlist
// (http/https/data/blob — never javascript: or file:), then WRAPPED so the
// rendered picture becomes double-click-to-enlarge like every other diagram
// (```svg code blocks, charts, mermaid, PlantUML). A plain <img> has no viewer
// binding and double-clicking it silently did nothing — the exact gap the
// "SVG 图片双击无法放大" report hit: the model emitted a markdown image, not a
// fenced ```svg block. The wrapper carries `md-img-wrap`/`md-img` classes that
// bindMdImagePopup + the assistant-bubble copy guard recognize.
renderer.image = (token: { href: string; title?: string | null; text: string }): string => {
  const src = (token.href ?? '').trim();
  const alt = esc(token.text ?? '');
  // Reject only when a scheme is present AND not in the safe list. Scheme-less
  // relative paths (/img/x.png, ./pic.svg) and protocol-relative (//host/p.png)
  // stay images — marked's previous default renderer + DOMPurify allowed them,
  // and same-origin/workspace-relative images are a normal model output. Only
  // javascript:/file:/data-text/html etc. become plain alt text, so a hostile
  // URL can never turn into an executable attribute.
  if (/^[a-z][a-z0-9+.-]*:/i.test(src) && !/^(https?:|data:|blob:)/i.test(src)) {
    return alt;
  }
  const title = token.title ? ` title="${attr(token.title)}"` : '';
  if (richPresentationEnabled() && isLottieSource(src)) return lottieImageHtml(src, alt);
  if (!richPresentationEnabled() && isRichMediaImageSource(src)) return fileLinkImageHtml(src, alt, title);
  return `<span class="md-img-wrap" data-viewer="img"><img class="md-img" src="${attr(assetUrlFor(src))}" alt="${alt}"${title} loading="lazy" decoding="async" /></span>`;
};

// P3-2：Lottie 动画与 WebP 内联预览属于富呈现表现包；未开启时按基础文件
// 链接交付（仍可点击打开），不把未启用的 JS 播放器或富预览塞进默认核心。
function isRichMediaImageSource(src: string): boolean {
  return isLottieSource(src) || /\.webp(?:[?#].*)?$/i.test(src) || /^data:image\/webp[;,]/i.test(src);
}

function fileLinkImageHtml(src: string, alt: string, title = ''): string {
  const href = attr(assetUrlFor(src));
  return `<a class="md-file-link" href="${href}"${title} target="_blank" rel="noopener noreferrer">${alt || esc(src)}</a>`;
}

// Lottie 动画（.lot / .lottie）不进 <img>（浏览器不会播），落一个占位节点，
// 由 lottiePlayer 在 DOM 入树后按需拉取并挂播放器。src 保持原样（本机绝对
// 路径或 URL），解析与读取都在播放器里按运行环境处理。
function lottieImageHtml(src: string, alt: string): string {
  return `<span class="md-img-wrap md-lottie-wrap">`
    + `<span class="md-lottie" data-lottie-src="${attr(src)}" role="img" aria-label="${alt}"></span>`
    + `</span>`;
}

// Links are allowed through but restricted to http(s)/mailto/# and forced to
// open in a new tab with noopener. A regular function (not arrow) so `this` is
// the renderer and marked's inline parser can render the label markdown
// ([**bold**](url) keeps its formatting).
renderer.link = function (
  this: { parser?: { parseInline(t: unknown[]): string } },
  token: { href: string; title?: string | null; text: string; tokens?: unknown[] },
): string {
  const href = token.href.trim();
  const label = token.tokens?.length && this.parser
    ? this.parser.parseInline(token.tokens)
    : esc(token.text);
  if (/^(https?:|mailto:|#)/i.test(href)) {
    const title = token.title ? ` title="${attr(token.title)}"` : '';
    return `<a href="${attr(href)}"${title} target="_blank" rel="noopener noreferrer">${label}</a>`;
  }
  // javascript:/data: and other schemes — render the label as plain text.
  return label;
};

// ── Inline `==text==` highlight extension (the literal "高亮" layer) ──
// `==important==` renders as <mark> — a soft accent background that pops
// against plain prose, satisfying the "highlight vs non-highlight" display
// distinction. Deliberately conservative so code-like text never triggers:
// the content must START with a non-space char and contain no '=' or newline,
// so `a == b`, `x === y`, and `if (a==b)` comparisons stay literal. Exported
// for the headless tests in markdown.test.ts (marked parses without a DOM).
export const highlightExt = {
  name: 'highlight',
  level: 'inline' as const,
  start: (src: string): number => src.indexOf('=='),
  tokenizer: (src: string) => {
    const m = /^==(\S[^=\n]*?)==/.exec(src);
    if (!m) return undefined;
    return { type: 'highlight', raw: m[0], text: m[1], tokens: [] };
  },
  renderer: (token: { text: string }): string => `<mark>${esc(token.text)}</mark>`,
};

// ── LaTeX math extension ($…$ inline, $$…$$ / \[…\] block) ──
// Math as raw TeX source is unreadable — every mainstream chat product renders
// it (KaTeX, local, offline). Delimiter rules deliberately mirror KaTeX's
// auto-render conservatism so prices never turn into formulas: the char right
// after an opening `$` must be a non-space, the char before the closing `$`
// must be a non-space AND the closing `$` must not be followed by a digit, and
// inline math cannot span lines. So "$100, plus tax $5" stays literal while
// "能量 $E=mc^2$" renders. Text containing CJK is left literal too — prose
// wrapped in $…$ is a formatting slip, not an equation. The \(…\) inline form
// is deliberately NOT supported: marked's escape rule consumes `\(` before
// inline extensions run (verified 2026-10-17), so half-matched pairs would
// swallow trailing prose — literal display beats wrong rendering. Exported for
// the headless tests (katex.renderToString needs no DOM).
export const mathExtInline = {
  name: 'inlineMath',
  level: 'inline' as const,
  start: (src: string): number => src.indexOf('$'),
  tokenizer: (src: string) => {
    // `\S` right after the opening fence, non-space right before the closing
    // one, no digit right after it — the price guard in one regex.
    const dollar = /^\$(?!\s)((?:\\.|[^$\n\\])*?\S)\$(?!\d)/.exec(src);
    if (!dollar) return undefined;
    return { type: 'inlineMath', raw: dollar[0], text: dollar[1], tokens: [] };
  },
  renderer: (token: { text: string }): string => renderKatex(token.text, false),
};

export const mathExtBlock = {
  name: 'blockMath',
  level: 'block' as const,
  start: (src: string): number => {
    const a = src.indexOf('$$');
    const b = src.indexOf('\\[');
    if (a < 0) return b;
    if (b < 0) return a;
    return Math.min(a, b);
  },
  tokenizer: (src: string) => {
    const dollars = /^\$\$([\s\S]+?)\$\$/.exec(src);
    if (dollars) return { type: 'blockMath', raw: dollars[0], text: dollars[1], tokens: [] };
    const bracket = /^\\\[([\s\S]+?)\\\]/.exec(src);
    if (bracket) return { type: 'blockMath', raw: bracket[0], text: bracket[1], tokens: [] };
    return undefined;
  },
  renderer: (token: { text: string }): string => renderKatex(token.text, true),
};

// Render one TeX snippet with KaTeX. CJK content and unparseable input come
// back as escaped literal text (throwOnError:false colors unknown TeX red —
// worse than leaving prose alone). output:'html' skips the MathML tree: DOMPurify
// keeps it, but it doubles the markup for no reader in a WebView context.
// Results are memoized: streaming re-renders the ACTIVE top-level block every
// throttled tick, and a formula-dense block (math answers) re-ran every already-
// closed KaTeX conversion per tick — hundreds of ms of main-thread work that
// grew with the block. KaTeX output is a pure function of (tex, displayMode),
// so a bounded cache is safe. Bounded, not grow-forever: a long session of
// math answers can churn thousands of distinct snippets.
const KATEX_MEMO_CAP = 512;
const katexMemo = new Map<string, string>();

// C1（2026-11-13 性能审计）：katex 从首屏链上拿下来。它自己是 512KB（占首屏
// JS 的 ~20%），而绝大多数会话根本不写公式——改成「文本里真的出现 $ 或 \ 才
// 拉这个 chunk」。marked 的扩展是同步的，所以必须在 parse 之前 await 完成
// 加载（见 renderMarkdownInner 入口）；没加载成功时公式退回字面文本，不会
// 报错、不会吞正文。
//
// CSS 也必须一起懒加载：静态的 `import 'katex/dist/katex.min.css'` 会让
// Rollup 在入口 chunk 里留一条 `import "./katex-<hash>.js"` 的副作用边
// （manualChunks 把 katex 包的所有 id 都归进同一个 chunk），于是 index.html
// 给这个 524KB chunk 挂了 modulepreload —— 体积一点没省，只是把执行推迟了。
// 两样都在 ensureKatex 里等，所以公式第一次上屏前样式已经就位，不会闪版。
type KatexModule = { renderToString: (tex: string, options?: Record<string, unknown>) => string };
let katexModule: KatexModule | null = null;
let katexLoading: Promise<void> | null = null;

/** 按需加载 KaTeX（JS + 样式）；重复调用共享同一个 promise。导出给测试与
 *  预加载方。样式失败不阻断公式渲染（退回浏览器默认排版），JS 失败则公式
 *  保持字面文本。 */
export async function ensureKatex(): Promise<void> {
  if (katexModule) return;
  katexLoading ??= Promise.all([
    import('katex'),
    import('katex/dist/katex.min.css').catch(() => undefined),
  ])
    .then(([mod]) => {
      katexModule = ((mod as { default?: KatexModule }).default ?? mod) as KatexModule;
    })
    .catch(() => {
      // 加载失败：公式位置保持字面文本，渲染链继续。
      katexLoading = null;
    });
  await katexLoading;
}

/** 文本里可能含公式的保守判定：$…$ / $$…$$ / \[ … \]。 */
function mayContainMath(text: string): boolean {
  return text.includes('$') || text.includes('\\[');
}

function renderKatex(tex: string, displayMode: boolean): string {
  const trimmed = tex.trim();
  if (!trimmed || /[一-鿿぀-ヿ가-힯]/.test(trimmed)) {
    return esc(tex);
  }
  const key = `${displayMode ? 'B' : 'I'}\u0000${trimmed}`;
  const hit = katexMemo.get(key);
  if (hit !== undefined) return hit;
  // 模块还没加载（或加载失败）：退回字面文本，且不入缓存——否则后面同一个
  // 公式即使 katex 已就绪也永远拿到字面值。
  if (!katexModule) return esc(tex);
  let out: string;
  try {
    out = katexModule.renderToString(trimmed, {
      displayMode,
      throwOnError: false,
      strict: false,
      output: 'html',
    });
  } catch {
    return esc(tex);
  }
  if (katexMemo.size >= KATEX_MEMO_CAP) {
    // Map iteration order is insertion order — drop the oldest entry.
    katexMemo.delete(katexMemo.keys().next().value as string);
  }
  katexMemo.set(key, out);
  return out;
}

const md = new Marked({ gfm: true, breaks: true, renderer });
md.use({ extensions: [highlightExt, mathExtInline, mathExtBlock] });

// ── Mermaid (lazy import — heavy module, ~600KB) ──

// ── Diagram render cache (mermaid / puml) ──
// Cold-session replay used to re-run the engines for the SAME source from
// scratch (mermaid parse+layout on the main thread, PlantUML TeaVM at Java
// speed) — a long session with a handful of diagrams took seconds to over ten
// seconds to reopen. Keyed by kind + theme + source; the cached value is the
// FINAL html (post-sanitize) so a hit skips the engine AND the sanitize pass.
// Bounded LRU: 40 entries is comfortably a session's worth of diagrams.
const diagramSvgCache = new Map<string, string>();
const DIAGRAM_SVG_CACHE_MAX = 40;

function diagramCacheKey(kind: 'mermaid' | 'puml' | 'chart', source: string): string {
  return `${kind}:${isDark() ? 'd' : 'l'}:${source}`;
}

function cacheDiagramSvg(key: string, html: string): void {
  diagramSvgCache.delete(key);
  diagramSvgCache.set(key, html);
  while (diagramSvgCache.size > DIAGRAM_SVG_CACHE_MAX) {
    const oldest = diagramSvgCache.keys().next().value as string;
    diagramSvgCache.delete(oldest);
  }
}

function lookupDiagramSvg(key: string): string | undefined {
  const hit = diagramSvgCache.get(key);
  if (hit === undefined) return undefined;
  diagramSvgCache.delete(key);
  diagramSvgCache.set(key, hit); // LRU touch
  return hit;
}

/** Cached SVGs embed engine-generated ids (mermaid-xxxx) plus their internal
 *  url(#id) / href="#id" references. A second copy of the same diagram on the
 *  page would collide those ids (markers/clipPaths would reach across). Every
 *  cache hit gets a unique id-prefix rewrite before insertion. */
let diagramCloneSeq = 0;
function dedupeSvgIds(svg: string): string {
  const prefix = `d${diagramCloneSeq++}_`;
  return svg
    .replace(/\bid="([^"]+)"/g, (_m, id: string) => `id="${prefix}${id}"`)
    .replace(/url\(#([^)]+)\)/g, (_m, id: string) => `url(#${prefix}${id})`)
    .replace(/href="#([^"]+)"/g, (_m, id: string) => `href="#${prefix}${id}"`);
}

/** Snapshot an echarts render for the cache: rewrite the fixed-size root
 *  `<svg width="W" height="H">` into a viewBox form so the CSS-forced
 *  100%×100% sizing scales the content instead of clipping it, then store. */
function cacheChartSvg(target: HTMLElement, key: string): void {
  const svg = target.querySelector('svg');
  if (!svg) return;
  const width = parseFloat(svg.getAttribute('width') ?? '');
  const height = parseFloat(svg.getAttribute('height') ?? '');
  // 尺寸守卫：echarts 对 0/极小容器（content-visibility 跳过的 bubble、
  // 布局未落地的会话恢复）吐的是坏图——grid/标签按 fallback 尺寸（100×100）
  // 挤压。这种渲染绝不入缓存：毒化一次，之后每次回放都命中同一张坏图，
  // 变形/遮挡稳定复现（2026-10-31「历史会话图表变形」主诉的毒化源）。
  // 阈值收在 fallback 之上（<=100 拦掉,合法窄容器误拦的代价只是多渲染一次,
  // 且 ResizeObserver 会重适配;毒化的代价是稳定复现的坏图）。
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 100 || height < 60) return;
  if (!svg.getAttribute('viewBox')) {
    svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  }
  svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
  const html = target.innerHTML;
  if (html) cacheDiagramSvg(key, html);
}

/** Whether a cached chart SVG still fits the slot it is about to fill. The
 *  cached viewBox bakes in the container geometry of whenever the chart was
 *  last rendered; replaying in a different-width container (session restore,
 *  sidebar state, window size) stretches that geometry into a meet-mode
 *  squeeze or clips it under the slot's overflow:hidden — the「历史会话图表
 *  变形/被遮住」replay. A hit is rejected when the slot is not measurable yet
 *  (content-visibility-skipped bubble: the miss path renders for real and its
 *  ResizeObserver re-fits once layout lands) or when the aspect ratio has
 *  drifted past tolerance. Exported for the replay-fit contract tests. */
export function cachedChartFits(svgHtml: string, target: HTMLElement): boolean {
  if (target.clientWidth < 100 || target.clientHeight < 60) return false;
  const vb = svgHtml.match(/viewBox="0 0 ([\d.]+) ([\d.]+)"/);
  if (!vb) return false;
  const vbW = parseFloat(vb[1]);
  const vbH = parseFloat(vb[2]);
  const svgRatio = vbW / vbH;
  if (!Number.isFinite(svgRatio) || svgRatio <= 0) return false;
  const slotRatio = target.clientWidth / target.clientHeight;
  return Math.abs(slotRatio - svgRatio) / svgRatio <= 0.25;
}

type MermaidAPI = typeof import('mermaid').default;
let mermaidMod: MermaidAPI | null = null;
let mermaidInitTheme: 'dark' | 'default' | null = null;

async function ensureMermaid(): Promise<MermaidAPI> {
  if (!mermaidMod) {
    mermaidMod = (await import('mermaid')).default;
  }
  const theme = isDark() ? 'dark' : 'default';
  if (mermaidInitTheme !== theme) {
    mermaidMod.initialize({
      startOnLoad: false,
      theme,
      securityLevel: 'strict',
      fontFamily: 'inherit',
    });
    mermaidInitTheme = theme;
  }
  return mermaidMod;
}

/**
 * Recover a slot's mermaid source. Prefer the `.mermaid-source code` text:
 * DOMPurify (SAFE_FOR_XML defaults on in v3.4.12) strips data-* attribute
 * VALUES containing `-->` / `<!--` / `]>` (its comment-marker mXSS defense) —
 * and mermaid edge syntax is literally `A-->B` — so `data-md-raw` cannot be
 * trusted as a source store once sanitize() has run. The source also lives as
 * element text, which sanitize never removes.
 */
function diagramRawOf(slot: HTMLElement): string {
  return slot.querySelector<HTMLElement>('.diagram-source code')?.textContent
    ?? slot.querySelector<HTMLElement>('.map-source code')?.textContent
    ?? slot.getAttribute('data-raw')
    ?? slot.getAttribute('data-map-raw')
    ?? '';
}

/**
 * GFM task lists (`- [ ]` / `- [x]`) arrive as `<input type="checkbox"
 * disabled>` — a dead control. Re-enable them and toggle a done style on the
 * parent `<li>` so users can actually tick items off. State is DOM-local by
 * design: the markdown source stays exactly what the model wrote (session
 * transcripts must replay identically), so a re-render resets to the authored
 * state. Clicks during streaming get rebuilt on the next render anyway.
 */
export function bindTaskCheckboxes(container: HTMLElement): void {
  const boxes = container.querySelectorAll<HTMLInputElement>('li > input[type="checkbox"]');
  for (const box of boxes) {
    box.removeAttribute('disabled');
    const li = box.parentElement;
    if (!li) continue;
    li.classList.add('task-item');
    if (box.hasAttribute('checked')) li.classList.add('task-done');
    box.addEventListener('click', () => {
      li.classList.toggle('task-done', box.checked);
    });
  }
}

// ── Suggested follow-ups (tappable next-question chips under a reply) ──
// The model ends a reply that opens an obvious next step with ONE HTML comment:
// `<!-- suggested: question? ;; question? -->`. The comment never renders
// during streaming (marked treats it as a comment; DOMPurify strips comments
// anyway), so extraction here is the only thing that can surface it — as
// tappable chips that send the question as the next user turn. Chat-level
// wiring: the chips dispatch a bubbling 'pure-followup' CustomEvent, and the
// owning ChatApp answers it on its own transcript (constructor listens on the
// transcript host and verifies the event target lives inside it).
const FOLLOWUP_COMMENT_RE = /<!--\s*suggested:\s*([\s\S]*?)-->/g;
const FOLLOWUP_MAX = 4;

export interface SuggestedFollowups {
  text: string;
  questions: string[];
}

/** Pull the suggested-followups comment out of a reply and strip it from the
 * rendered text. List bullets the model may have wrapped questions in
 * (`- …`, `1. …`) are cleaned off; empty pieces and anything past 4 are
 * dropped. No comment → text unchanged, zero questions. */
export function extractSuggestedFollowups(md: string): SuggestedFollowups {
  const questions: string[] = [];
  const text = md.replace(FOLLOWUP_COMMENT_RE, (_m, body: string) => {
    for (const piece of body.split(';;')) {
      const q = piece.trim().replace(/^[-*•\d.)\s]+/, '').trim();
      if (q && questions.length < FOLLOWUP_MAX) questions.push(q);
    }
    return '';
  });
  return { text, questions };
}

/** Render the extracted questions as a chip row appended to the bubble.
 * textContent (not innerHTML) keeps question text inert by construction.
 * Exported for the DOM tests (same rationale as bindTaskCheckboxes). */
export function appendFollowupChips(container: HTMLElement, questions: string[]): void {
  if (questions.length === 0 || container.querySelector('.followup-chips')) return;
  const row = document.createElement('div');
  row.className = 'followup-chips';
  for (const q of questions) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'followup-chip';
    chip.textContent = q;
    chip.addEventListener('click', () => {
      chip.dispatchEvent(new CustomEvent('pure-followup', { detail: q, bubbles: true }));
    });
    row.appendChild(chip);
  }
  container.appendChild(row);
}

// 图示渲染耗时埋点（2026-12-06 三案例判例）：GUI 上「正在渲染图形…」体感卡住
// 时，stats.json 里查不到任何渲染耗时。只记 loading→终态 的墙钟时间，不进 DOM、
// 不改消息；小图不刷屏，慢图留一条可检索的 [perf] 行供复验时抓。
const diagramRenderStart = new WeakMap<HTMLElement, number>();
const DIAGRAM_PERF_MIN_MS = 50;

function setDiagramState(slot: HTMLElement, state: DiagramState, message = '', opts: { retryable?: boolean } = {}): void {
  if (state === 'loading') {
    diagramRenderStart.set(slot, performance.now());
  } else {
    const started = diagramRenderStart.get(slot);
    if (started !== undefined) {
      diagramRenderStart.delete(slot);
      const elapsed = Math.max(0, Math.round(performance.now() - started));
      if (elapsed >= DIAGRAM_PERF_MIN_MS) {
        console.debug(`[perf] diagram ${slot.getAttribute('data-diagram-kind') ?? '?'} ${state} ${elapsed}ms raw=${diagramRawOf(slot).length}`);
      }
    }
  }
  slot.setAttribute('data-state', state);
  slot.setAttribute('aria-busy', String(state === 'loading'));
  if (state === 'error') recordFormValidation(slot.getAttribute('data-diagram-kind'), 'failed', message);
  const error = slot.querySelector<HTMLElement>('.diagram-error');
  if (error) {
    // retryable 默认 false（2026-11-17 用户定调：没渲染出来的错误卡不给重试
    // 按钮——点了必然原地复发，真机判例「重试被连环点击无成效」）。只有
    // 显式声明可自愈的失败类（如 chart 模块加载的瞬时网络失败）才 opts
    // retryable:true。出路写在 message 里，源内容走工具栏「查看数据」。
    const retryable = opts.retryable ?? false;
    error.innerHTML = state === 'error'
      ? `<strong>${esc(t('diagram.renderFailed'))}</strong><span>${esc(message)}</span>` +
        (retryable ? `<button type="button" class="diagram-retry">${esc(t('diagram.retry'))}</button>` : '')
      : '';
  }
  // The "已自动修复" badge is only valid while the CURRENT preview came from a
  // repaired source — drop it whenever the slot leaves the preview state (a
  // retry or a theme re-render may not need repair; a failed render must not
  // keep implying the output was auto-fixed). Its stored source goes with it,
  // so a stale entry can never be read by a later badge click.
  if (state !== 'preview') {
    slot.querySelector('.diagram-repaired')?.remove();
    repairedSources.delete(slot);
  }
}

/**
 * Append a subtle "已自动修复" badge to a slot whose source was repaired by
 * the fault-tolerance layer (see src/shared/parseRepair.ts). Positioned at the
 * slot's top-left corner, opposite the hover download pill. Clicking the badge
 * (or pressing Enter/Space on it) opens the original-vs-repaired diff viewer;
 * the click is stopped from bubbling so it never also opens the diagram viewer.
 */
function markDiagramRepaired(slot: HTMLElement, repairedSource: string): void {
  if (slot.querySelector('.diagram-repaired')) return;
  repairedSources.set(slot, repairedSource);
  const badge = document.createElement('span');
  badge.className = 'diagram-repaired';
  badge.textContent = t('diagram.repaired');
  badge.title = t('diagram.repaired.hint');
  badge.setAttribute('role', 'button');
  badge.setAttribute('tabindex', '0');
  badge.addEventListener('click', (event) => {
    event.stopPropagation();
    openRepairDiff(slot);
  });
  badge.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    openRepairDiff(slot);
  });
  slot.appendChild(badge);
  // map-slot 不带 data-diagram-kind（它是独立形态的 slot），按 class 判定。
  recordFormValidation(
    slot.classList.contains('map-slot') ? 'map' : slot.getAttribute('data-diagram-kind'),
    'repaired',
  );
}

// ── Form-validation truth feedback（刀 6 校验真话回流，2026-11-03）──
// 事件器实现在 shared/formValidationFeedback.ts（CLI 面投影失败回流共用同
// 一实例）；此处 re-export 保住既有 import 与测试锚不变。GUI 挂点：错误卡
// （setDiagramState/setMapState 的 error 分支）与自动修复 badge
// （markDiagramRepaired）；CLI 挂点见 cliDiagram.ts。
export {
  recordFormValidation,
  takeFormValidationFeedback,
} from '../shared/formValidationFeedback';
export type { FormValidationEvent } from '../shared/formValidationFeedback';

// ── Repair-diff viewer: original source vs repaired source ──

/** A line-level diff entry for the repair-diff viewer's side-by-side panels. */
export interface RepairDiffLine {
  kind: 'same' | 'changed';
  /** Original line — undefined for a pure addition. */
  left?: string;
  /** Repaired line — undefined for a pure removal. */
  right?: string;
}

/**
 * Line-level diff between the original and repaired sources: LCS alignment
 * with a coalescing pass that pairs adjacent removed/added runs into aligned
 * "changed" rows, so a replacement like an unclosed `]` reads as one row of
 * red-left / green-right instead of two misaligned rows. Pure (no DOM) so the
 * headless markdown tests can cover it directly.
 */
export function diffLines(original: string, repaired: string): RepairDiffLine[] {
  const A = linesOf(original);
  const B = linesOf(repaired);
  const n = A.length;
  const m = B.length;

  // LCS 表是 O(n·m) 内存：图表源码通常只有几百行，但上千行就会膨胀到
  // 百万级单元格（几十 MB）拖慢界面。超过 100 万格上限退化为逐行位置对拍，
  // 仍然给出可读的红绿对照，不拼内存。
  const raw: RepairDiffLine[] = [];
  if (n * m > 1_000_000) {
    const shared = Math.min(n, m);
    for (let i = 0; i < shared; i++) {
      raw.push(A[i] === B[i]
        ? { kind: 'same', left: A[i], right: B[i] }
        : { kind: 'changed', left: A[i], right: B[i] });
    }
    for (let i = shared; i < n; i++) raw.push({ kind: 'changed', left: A[i] });
    for (let j = shared; j < m; j++) raw.push({ kind: 'changed', right: B[j] });
  } else {
    // LCS length table (bottom-up). Diagram sources are tiny (typically < 200
    // lines) so the O(n·m) table is a non-issue.
    const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }

    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (A[i] === B[j]) {
        raw.push({ kind: 'same', left: A[i], right: B[j] });
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        raw.push({ kind: 'changed', left: A[i] });
        i++;
      } else {
        raw.push({ kind: 'changed', right: B[j] });
        j++;
      }
    }
    while (i < n) { raw.push({ kind: 'changed', left: A[i] }); i++; }
    while (j < m) { raw.push({ kind: 'changed', right: B[j] }); j++; }
  }

  // Coalesce adjacent one-sided rows so replacements pair up per row.
  const merged: RepairDiffLine[] = [];
  let k = 0;
  while (k < raw.length) {
    if (raw[k].left !== undefined && raw[k].right !== undefined) {
      merged.push(raw[k]);
      k++;
      continue;
    }
    const removals: string[] = [];
    const additions: string[] = [];
    while (k < raw.length && (raw[k].left === undefined || raw[k].right === undefined)) {
      if (raw[k].right === undefined) removals.push(raw[k].left ?? '');
      else additions.push(raw[k].right ?? '');
      k++;
    }
    const rows = Math.max(removals.length, additions.length);
    for (let r = 0; r < rows; r++) {
      merged.push({ kind: 'changed', left: removals[r], right: additions[r] });
    }
  }
  return merged;
}

/**
 * Split source text into lines for the diff. split('\n') always appends one
 * phantom empty element after a final newline (e.g. 'A\n' → ['A', '']); drop
 * exactly that one so a mere trailing-newline difference between the two sides
 * never renders a noise row. Any further trailing empties ('A\n\n' → ['A',''])
 * are real blank lines and stay.
 */
function linesOf(s: string): string[] {
  if (s === '') return [];
  const parts = s.split('\n');
  if (parts[parts.length - 1] === '') parts.pop();
  return parts;
}

// One repair-diff viewer may be open at a time; track its cleanup so opening
// another — or a diagram viewer, which must not stack overlays — releases the
// previous one's document/window listeners (a leak when only `.remove()` ran).
let activeRepairDiffCleanup: (() => void) | null = null;

/**
 * Open the original-vs-repaired source diff for a slot whose badge was
 * clicked. Dismiss with the close button, backdrop click, or Escape; the
 * overlay is a dark scrim matching the diagram viewer, with a scrollable
 * side-by-side grid where changed lines get red-left / green-right tints.
 */
function openRepairDiff(slot: HTMLElement): void {
  const repaired = repairedSources.get(slot);
  const original = diagramRawOf(slot);
  if (repaired === undefined || original === repaired) return;
  const rows = diffLines(original, repaired);

  // Never stack overlays: release an open diagram viewer, then any prior diff.
  activeViewerCleanup?.();
  activeRepairDiffCleanup?.();

  const overlay = document.createElement('div');
  overlay.className = 'repair-diff-overlay';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-label', t('diagram.repaired.diffTitle'));

  const panel = document.createElement('div');
  panel.className = 'repair-diff-panel';

  const head = document.createElement('div');
  head.className = 'repair-diff-head';
  const title = document.createElement('span');
  title.className = 'repair-diff-title';
  title.textContent = t('diagram.repaired.diffTitle');
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'mermaid-viewer-close repair-diff-close';
  close.innerHTML = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>';
  close.title = t('diagram.repaired.close');
  close.setAttribute('aria-label', t('diagram.repaired.close'));
  close.addEventListener('click', cleanup);
  head.append(title, close);

  const scroll = document.createElement('div');
  scroll.className = 'repair-diff-scroll';

  // Sticky header row: empty gutter, 原始源码, empty gutter, 修复后 — the same
  // 4-column grid as the rows below, so the labels always align with cells.
  const headRow = document.createElement('div');
  headRow.className = 'repair-diff-row repair-diff-head-row';
  headRow.append(
    document.createElement('span'),
    labelSpan(t('diagram.repaired.original'), 'repair-diff-label-left'),
    document.createElement('span'),
    labelSpan(t('diagram.repaired.repairedLabel'), 'repair-diff-label-right'),
  );
  scroll.appendChild(headRow);

  let lnA = 0;
  let lnB = 0;
  for (const row of rows) {
    const rowEl = document.createElement('div');
    rowEl.className = `repair-diff-row ${row.kind}`;
    if (row.left !== undefined) lnA++;
    if (row.right !== undefined) lnB++;
    rowEl.append(
      lineNum(row.left !== undefined ? lnA : ''),
      cell(row.left, 'left'),
      lineNum(row.right !== undefined ? lnB : ''),
      cell(row.right, 'right'),
    );
    scroll.appendChild(rowEl);
  }

  panel.append(head, scroll);
  overlay.appendChild(panel);

  const onKey = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') cleanup();
  };
  function cleanup(): void {
    activeRepairDiffCleanup = null;
    document.removeEventListener('keydown', onKey);
    overlay.remove();
  }
  document.addEventListener('keydown', onKey);
  overlay.addEventListener('mousedown', (e) => {
    if (e.target === overlay) cleanup();
  });
  document.body.appendChild(overlay);
  activeRepairDiffCleanup = cleanup;
}

function labelSpan(text: string, className: string): HTMLElement {
  const el = document.createElement('span');
  el.className = className;
  el.textContent = text;
  return el;
}

function lineNum(text: number | ''): HTMLElement {
  const el = document.createElement('span');
  el.className = 'repair-diff-ln';
  el.textContent = text === '' ? '' : String(text);
  return el;
}

function cell(text: string | undefined, side: 'left' | 'right'): HTMLElement {
  const el = document.createElement('pre');
  el.className = `repair-diff-cell ${side}`;
  el.textContent = text ?? '';
  if (text === undefined) el.classList.add('empty');
  return el;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs = DIAGRAM_RENDER_TIMEOUT_MS): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error(t('diagram.renderFailed'))), timeoutMs);
    promise.then((value) => { window.clearTimeout(timer); resolve(value); }, (err) => {
      window.clearTimeout(timer);
      reject(err);
    });
  });
}

function mermaidRawOf(slot: HTMLElement): string {
  return diagramRawOf(slot);
}

async function renderMermaidNodes(container: HTMLElement): Promise<void> {
  const slots = Array.from(container.querySelectorAll<HTMLElement>('.mermaid-slot:not([data-processed])'))
    .filter((slot) => !streamFenceOpen(slot));
  if (slots.length === 0) return;
  const attempts = slots.map((slot) => ({
    slot,
    version: nextDiagramRenderVersion(slot),
  }));

  let mermaid: MermaidAPI;
  try {
    mermaid = await withTimeout(ensureMermaid());
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    // Full stack to the console: the card only shows the message, but the
    // stack names the exact module and byte offset for diagnosis.
    console.error('[pure] mermaid module load failed:', err);
    for (const { slot, version } of attempts) {
      if (!isCurrentDiagramRender(slot, version)) continue;
      slot.setAttribute('data-processed', 'true');
      setDiagramState(slot, 'error', `${t('diagram.loadFailed')}（流程图模块）：${detail}`);
    }
    return;
  }

  for (const { slot, version } of attempts) {
    await yieldFrame(); // 多图分帧:每张之间让 UI 呼吸一格,不再整批冻结
    await processMermaidSlot(slot, version, mermaid);
  }
}

/** One mermaid slot, claim → parse → render → 终态. Shared by the batch pass
 *  (renderMermaidNodes) and the document-order dispatcher. Note: unlike the
 *  other five kinds the mermaid claim lives INSIDE the body (claim happens
 *  after the target check, per the original batch loop). */
async function processMermaidSlot(slot: HTMLElement, version: number, mermaid: MermaidAPI): Promise<void> {
  const target = slot.querySelector<HTMLElement>('.mermaid-target');
  if (!target) {
    if (isCurrentDiagramRender(slot, version)) {
      slot.setAttribute('data-processed', 'true');
      setDiagramState(slot, 'error', t('diagram.missingTarget'));
    }
    return;
  }
  const raw = mermaidRawOf(slot);
  if (!isCurrentDiagramRender(slot, version)) return;
  slot.setAttribute('data-processed', 'true');
  setDiagramState(slot, 'loading');
  // 渲染缓存命中:同源码同主题直接复用上次渲染结果(冷会话恢复/回放零重渲)。
  const cacheKey = diagramCacheKey('mermaid', raw);
  const cachedSvg = lookupDiagramSvg(cacheKey);
  if (cachedSvg !== undefined) {
    if (!isCurrentDiagramRender(slot, version)) return;
    target.innerHTML = dedupeSvgIds(cachedSvg);
    setDiagramState(slot, 'preview');
    return;
  }
  try {
    const id = `mermaid-${Math.random().toString(36).slice(2, 10)}`;
    const { svg } = await withTimeout(mermaid.render(id, raw));
    if (!isCurrentDiagramRender(slot, version)) return;
    target.innerHTML = svg;
    cacheDiagramSvg(cacheKey, svg);
    setDiagramState(slot, 'preview');
  } catch (err) {
    if (!isCurrentDiagramRender(slot, version)) return;
    // Smart fault tolerance: a slightly-broken source (stray fence/backticks,
    // leading prose before the diagram start line, HTML comments, a trailing
    // line truncated mid-edge) is repaired and re-rendered once. Only the
    // ORIGINAL error surfaces when the repaired source also fails, so the
    // user always sees the real reason and can retry by hand.
    const repaired = repairMermaidSource(raw);
    if (repaired.repaired) {
      const repairedKey = diagramCacheKey('mermaid', repaired.source);
      const repairedCached = lookupDiagramSvg(repairedKey);
      if (repairedCached !== undefined) {
        if (!isCurrentDiagramRender(slot, version)) return;
        target.innerHTML = dedupeSvgIds(repairedCached);
        markDiagramRepaired(slot, repaired.source);
        setDiagramState(slot, 'preview');
        return;
      }
      try {
        const retryId = `mermaid-${Math.random().toString(36).slice(2, 10)}`;
        const { svg } = await withTimeout(mermaid.render(retryId, repaired.source));
        if (!isCurrentDiagramRender(slot, version)) return;
        target.innerHTML = svg;
        cacheDiagramSvg(repairedKey, svg);
        markDiagramRepaired(slot, repaired.source);
        setDiagramState(slot, 'preview');
        return;
      } catch { /* repaired source also failed → show the original error */ }
    }
    setDiagramState(slot, 'error', t('diagram.renderFailed'));
  }
}

// ── PlantUML (```puml / ```plantuml blocks) ──
// The engine is the real PlantUML compiled to JavaScript (@plantuml/core) and
// it is loaded lazily, so a session that never emits a puml block never pays
// for it. Rendering is local, which is the point: the old implementation built
// a plantuml.com URL and let the WebView fetch the picture, so no network (or a
// proxy that cannot reach it) meant a blank card with a "needs the internet"
// error. Nothing here touches the network.

// Engine chunk + Graphviz layout are ~6MB and the first render also pays engine
// start-up, so PlantUML gets a more generous window than mermaid/echarts before
// the card reports a timeout (its 重试 button re-runs the whole path).
const PUML_RENDER_TIMEOUT_MS = 30_000;

let plantumlMod: typeof import('./plantumlDiagram') | null = null;

async function ensurePlantuml(): Promise<typeof import('./plantumlDiagram')> {
  if (!plantumlMod) {
    try {
      plantumlMod = await withTimeout(import('./plantumlDiagram'), PUML_RENDER_TIMEOUT_MS);
    } catch {
      // A failed FETCH is not cached, so one retry heals a transient chunk
      // load failure; the module itself keeps its own retryable engine state.
      plantumlMod = await withTimeout(import('./plantumlDiagram'), PUML_RENDER_TIMEOUT_MS);
    }
  }
  return plantumlMod;
}

/** Fill every unprocessed `.puml-slot`'s target with a locally rendered SVG. */
async function renderPumlNodes(container: HTMLElement): Promise<void> {
  const slots = Array.from(container.querySelectorAll<HTMLElement>('.puml-slot:not([data-processed])'))
    .filter((slot) => !streamFenceOpen(slot));
  if (slots.length === 0) return;
  const attempts = slots.map((slot) => ({ slot, version: nextDiagramRenderVersion(slot) }));
  for (const { slot, version } of attempts) {
    if (!isCurrentDiagramRender(slot, version)) continue;
    slot.setAttribute('data-processed', 'true');
    setDiagramState(slot, 'loading');
  }

  let mod: typeof import('./plantumlDiagram');
  try {
    mod = await ensurePlantuml();
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    console.error('[pure] PlantUML module load failed:', err);
    for (const { slot, version } of attempts) {
      if (!isCurrentDiagramRender(slot, version)) continue;
      setDiagramState(slot, 'error', `${t('diagram.loadFailed')}（PlantUML 模块）：${detail}`);
    }
    return;
  }

  const dark = isDark();
  for (const { slot, version } of attempts) {
    await yieldFrame(); // 多图分帧:TeaVM 渲染是秒级同步开销,图间让帧
    await processPumlSlot(slot, version, mod, dark);
  }
}

/** One puml slot, parse → render → sanitize → 终态 (claim lives in the batch
 *  header / the dispatcher's claim helper). */
async function processPumlSlot(slot: HTMLElement, version: number, mod: typeof import('./plantumlDiagram'), dark: boolean): Promise<void> {
  if (!isCurrentDiagramRender(slot, version)) return;
  const target = slot.querySelector<HTMLElement>('.puml-target');
  if (!target) {
    setDiagramState(slot, 'error', t('diagram.missingTarget'));
    return;
  }
  const source = diagramRawOf(slot);
  // 渲染缓存命中(同 mermaid):省掉 TeaVM 引擎秒级渲染 + sanitize 整趟。
  const cacheKey = diagramCacheKey('puml', source);
  const cachedHtml = lookupDiagramSvg(cacheKey);
  if (cachedHtml !== undefined) {
    if (!isCurrentDiagramRender(slot, version)) return;
    target.innerHTML = cachedHtml;
    setDiagramState(slot, 'preview');
    return;
  }
  try {
    // The engine renders ARBITRARY source into a picture — including its own
    // syntax-error picture — so a bad diagram still shows what is wrong.
    const svg = await withTimeout(mod.renderPlantumlToSvg(source, { dark }), PUML_RENDER_TIMEOUT_MS);
    if (!isCurrentDiagramRender(slot, version)) return;
    const clean = sanitizeSvgSource(svg);
    if (!clean) {
      setDiagramState(slot, 'error', t('diagram.renderFailed'));
      return;
    }
    target.innerHTML = clean;
    cacheDiagramSvg(cacheKey, clean);
    setDiagramState(slot, 'preview');
  } catch (err) {
    if (!isCurrentDiagramRender(slot, version)) return;
    const detail = err instanceof Error && err.message ? `：${err.message}` : '';
    setDiagramState(slot, 'error', `${t('diagram.renderFailed')}${detail}`);
  }
}

// ── Inline SVG (```svg blocks) ──

/**
 * Split a fenced SVG source into independent top-level documents. The system
 * prompt (SVG_OUTPUT_PROMPT) tells multi-image requests to emit one ```svg
 * block per image; this splitter is the fallback for models that still answer
 * a "make two options" request with two root `<svg>` elements inside one
 * block — keeping both roots in one preview would shrink each into the same
 * card. Nested SVGs stay inside their owning root. Malformed/unclosed input
 * is returned as one source so the existing repair path can handle it
 * instead of silently dropping part of the diagram.
 */
export function splitTopLevelSvgSources(source: string): string[] {
  const trimmed = source.trim();
  if (!trimmed) return [];

  const tags = findSvgTags(trimmed);
  const roots: Array<{ start: number; end: number }> = [];
  let depth = 0;
  let rootStart = -1;
  for (const tag of tags) {
    if (tag.closing) {
      if (depth === 0) return [trimmed];
      depth--;
      if (depth === 0 && rootStart >= 0) {
        roots.push({ start: rootStart, end: tag.end });
        rootStart = -1;
      }
      continue;
    }

    if (depth === 0) rootStart = tag.start;
    if (!tag.selfClosing) depth++;
    if (depth === 0 && rootStart >= 0) {
      roots.push({ start: rootStart, end: tag.end });
      rootStart = -1;
    }
  }

  // Keep incomplete, prose-wrapped, or comment-separated input intact so no
  // source text is silently discarded and the existing repair path can handle it.
  if (depth !== 0 || rootStart >= 0 || roots.length < 2) return [trimmed];
  const first = roots[0];
  const last = roots[roots.length - 1];
  if (!isSvgSeparator(trimmed.slice(0, first.start)) || !isSvgSeparator(trimmed.slice(last.end))) {
    return [trimmed];
  }
  for (let i = 1; i < roots.length; i++) {
    if (!isSvgSeparator(trimmed.slice(roots[i - 1].end, roots[i].start))) return [trimmed];
  }
  return roots.map(({ start, end }) => trimmed.slice(start, end));
}

function isSvgSeparator(source: string): boolean {
  return source.replace(/<!--[\s\S]*?-->/g, '').trim() === '';
}

interface SvgTag {
  start: number;
  end: number;
  closing: boolean;
  selfClosing: boolean;
}

function findSvgTags(source: string): SvgTag[] {
  const tags: SvgTag[] = [];
  for (let i = 0; i < source.length; i++) {
    if (source.startsWith('<!--', i)) {
      const end = source.indexOf('-->', i + 4);
      i = end < 0 ? source.length : end + 2;
      continue;
    }
    if (source.startsWith('<![CDATA[', i)) {
      const end = source.indexOf(']]>', i + 9);
      i = end < 0 ? source.length : end + 2;
      continue;
    }
    if (source[i] !== '<') continue;
    const remainder = source.slice(i);
    const name = remainder.match(/^<\/?svg(?=[\s/>])/i);
    if (!name) continue;

    let quote: '"' | "'" | null = null;
    let end = i + name[0].length;
    for (; end < source.length; end++) {
      const char = source[end];
      if (quote) {
        if (char === quote) quote = null;
      } else if (char === '"' || char === "'") {
        quote = char;
      } else if (char === '>') {
        break;
      }
    }
    if (quote || end >= source.length) return tags;
    const raw = source.slice(i, end + 1);
    tags.push({
      start: i,
      end: end + 1,
      closing: /^<\//.test(name[0]),
      selfClosing: !/^<\//.test(name[0]) && /\/\s*>$/.test(raw),
    });
    i = end;
  }
  return tags;
}

/**
 * Sanitize a model-generated SVG string for inline display. DOMPurify strips
 * <script>, event-handler attributes, and javascript: URLs even inside the SVG
 * namespace, so the rendered picture can never execute. Accepts a full
 * `<svg …>…</svg>` document or a bare fragment (wrapped in a root).
 */
function sanitizeSvgSource(src: string): string {
  // A leading XML prolog / doctype (PlantUML and some models emit one) is not
  // part of the document element — keeping it while testing for `<svg` would
  // miss the root and wrap a real document inside another one.
  const trimmed = src.trim().replace(/^(?:<\?xml[^>]*\?>|<![^>]*>)\s*/i, '');
  if (!trimmed) return '';
  const wrapped = /^<svg[\s>]/i.test(trimmed)
    ? trimmed
    : `<svg xmlns="http://www.w3.org/2000/svg">${trimmed}</svg>`;
  return DOMPurify.sanitize(wrapped);
}

/**
 * Wrap consecutive SVG blocks in a small gallery. Marked emits fenced blocks as
 * sibling elements with only whitespace text between them, so grouping at this
 * point preserves the author's order while leaving paragraphs and other media
 * as explicit separators. A single SVG remains unwrapped and uses the compact
 * half-width preview style.
 */
export function groupAdjacentSvgSlots(container: HTMLElement): void {
  const slots: HTMLElement[] = [];
  const flush = () => {
    if (slots.length < 2) {
      slots.length = 0;
      return;
    }
    const first = slots[0];
    const parent = first.parentElement;
    if (!parent) {
      slots.length = 0;
      return;
    }
    const gallery = document.createElement('div');
    gallery.className = 'svg-gallery';
    parent.insertBefore(gallery, first);
    for (const slot of slots) gallery.appendChild(slot);
    slots.length = 0;
  };

  for (const child of Array.from(container.children)) {
    if (child.classList.contains('svg-slot')) {
      slots.push(child as HTMLElement);
    } else {
      flush();
    }
  }
  flush();
}

/** Fill every unprocessed `.svg-slot`'s target with the rendered SVG. */
async function renderSvgNodes(container: HTMLElement): Promise<void> {
  const slots = Array.from(container.querySelectorAll<HTMLElement>('.svg-slot:not([data-processed])'))
    .filter((slot) => !streamFenceOpen(slot));
  if (slots.length === 0) return;
  const attempts = slots.map((slot) => ({ slot, version: nextDiagramRenderVersion(slot) }));

  // Commit the loading state before doing any sanitization/injection. Yielding
  // one frame gives the WebView a chance to paint the square placeholder so a
  // large SVG source can never flash on screen while it is being prepared.
  for (const { slot } of attempts) {
    slot.setAttribute('data-processed', 'true');
    slot.setAttribute('data-view', 'preview');
    const target = slot.querySelector<HTMLElement>('.svg-target');
    if (target) target.innerHTML = '';
    setDiagramState(slot, 'loading');
  }
  await new Promise<void>((resolve) => {
    if (typeof requestAnimationFrame === 'function') {
      // Two frames give the WebView one complete paint opportunity between
      // loading-state commit and SVG sanitization/injection.
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    } else {
      setTimeout(resolve, 0);
    }
  });

  for (const { slot, version } of attempts) {
    await processSvgSlot(slot, version);
  }
}

/** One svg slot, sanitize (+repair) → inject → 终态 (claim lives in the batch
 *  header / the dispatcher's claim helper). */
async function processSvgSlot(slot: HTMLElement, version: number): Promise<void> {
  // A retry or newer render invalidates this attempt while it is yielding.
  // Never let stale sanitization overwrite the newer preview/error state.
  if (!isCurrentDiagramRender(slot, version)) return;
  const target = slot.querySelector<HTMLElement>('.svg-target');
  if (!target) {
    setDiagramState(slot, 'error', t('diagram.missingTarget'));
    return;
  }
  const src = diagramRawOf(slot);
  if (!src.trim()) {
    setDiagramState(slot, 'error', t('diagram.svgEmpty'));
    return;
  }
  let svg = sanitizeSvgSource(src);
  let repairedSource: string | null = null;
  if (!svg) {
    // Smart fault tolerance: a fenced / prose-wrapped or truncated document
    // is extracted or completed, then sanitized once more before giving up.
    const repaired = repairSvgSource(src);
    if (repaired.repaired) {
      svg = sanitizeSvgSource(repaired.source);
      if (svg) repairedSource = repaired.source;
    }
  }
  if (!svg) {
    setDiagramState(slot, 'error', t('diagram.svgFailed'));
    return;
  }
  // Commit to this render BEFORE touching the DOM: a stale attempt (already
  // superseded by a retry/theme re-render) must never append its repair
  // badge to a preview that did not actually come from a repaired source.
  if (!isCurrentDiagramRender(slot, version)) return;
  target.innerHTML = svg;
  if (repairedSource) markDiagramRepaired(slot, repairedSource);
  setDiagramState(slot, 'preview');
}

// ── Native charts (```chart blocks) ──
// Parse a line-based data DSL into a ChartSpec, then render it with the lazily
// loaded echarts module (src/ui/echartsChart.ts). The parser stays dependency-
// free and is tuned for AI-generated output (units, weather tables, full-width
// punctuation); rendering delegates to echarts' SVG renderer.

export interface ChartSeries {
  label: string;
  value: number;
}

/** One named column of a multi-series chart (header row + multiple numeric columns). */
export interface ChartMultiSeries {
  name: string;
  data: ChartSeries[];
}

/** One node of a hierarchical chart (tree / treemap / sunburst). */
export interface ChartNode {
  name: string;
  value?: number;
  children?: ChartNode[];
}

export type ChartType =
  | 'bar' | 'hbar' | 'line' | 'pie'
  | 'scatter' | 'kline' | 'radar'
  | 'tree' | 'treemap' | 'sunburst';

export interface ChartSpec {
  type: ChartType;
  title: string;
  unit: string;
  data: ChartSeries[];
  /** Present when the source carries a header plus >=2 numeric columns: one entry per column. */
  series?: ChartMultiSeries[];
  /** scatter points, grouped into named series (single series for the line DSL). */
  scatter?: Array<{ name: string; points: Array<{ name: string; value: [number, number] }> }>;
  /** kline candles, one per date; value order is [open, close, low, high]. */
  ohlc?: Array<{ date: string; value: [number, number, number, number] }>;
  /** radar axis names (indicators). */
  indicators?: string[];
  /** radar series: one entry per named row. */
  radarData?: Array<{ name: string; value: number[] }>;
  /** Root node for tree / treemap / sunburst hierarchical charts. */
  tree?: ChartNode;
}

/**
 * Parse the ```chart DSL into a ChartSpec. Supported forms:
 *
 *   type: bar | hbar | line | pie        (default bar; `type:` or bare word)
 *   title: …
 *   unit: …
 *   一月 120                              (one `label value` per line; also
 *   二月 180                                accepts `label, 120`, `label:120`,
 *                                           tab-separated, or CSV)
 *
 * Multi-series (line/bar/hbar): a header row plus rows with >=2 numeric
 * columns renders one series per column — the first column is the x label:
 *
 *   日期 北京 上海
 *   周一 25 27
 *   周二 26 28
 *
 * The same shape works as a markdown table (`| 日期 | 北京 | 上海 |`), CSV,
 * or tab-separated rows; without a header the series fall back to
 * `系列1/系列2/…`. A JSON payload (`{ "type": "pie", "data": [["a",1],…] }`)
 * is also accepted. Throws on unparseable input.
 */
/**
 * Multi-series / echarts-native JSON forms for bar/line/hbar/pie:
 *   { type?, series: [{ name?, type?, data: [v…] | [[label,v]…] | [{label,value}…] }],
 *     labels? | categories? | xAxis?.data?, legend?, title?, unit? }
 * Models emit echarts-shaped options constantly; the flat `data` array stays
 * the primary shape, this just stops the natural shapes from erroring out.
 * Returns null when there is no usable series payload (caller throws then).
 */
function chartSpecFromSeriesJson(obj: Record<string, unknown>, type: ChartSpec['type'], title: string, unit: string): ChartSpec | null {
  const seriesRows = Array.isArray(obj.series) ? obj.series : null;
  if (!seriesRows) return null;

  const labels: string[] = (() => {
    for (const candidate of [obj.labels, obj.categories, obj.xAxis]) {
      const arr = Array.isArray(candidate)
        ? candidate
        : (candidate && typeof candidate === 'object' && Array.isArray((candidate as Record<string, unknown>).data))
          ? ((candidate as Record<string, unknown>).data as unknown[])
          : null;
      if (!arr) continue;
      const names = arr.map((v) => {
        if (typeof v === 'string') return v;
        if (Array.isArray(v)) return String(v[0] ?? '');
        if (v && typeof v === 'object') {
          const cell = v as Record<string, unknown>;
          return String(cell.name ?? cell.label ?? '');
        }
        return String(v ?? '');
      }).filter(Boolean);
      if (names.length > 0) return names;
    }
    return [];
  })();
  const legend = Array.isArray(obj.legend) ? obj.legend.map((v) => String(v)) : [];

  const multi: ChartMultiSeries[] = [];
  const flat: ChartSeries[] = [];
  seriesRows.forEach((s, si) => {
    const row = (s && typeof s === 'object') ? s as Record<string, unknown> : {};
    const dataArr = Array.isArray(row.data) ? row.data : null;
    if (!dataArr) return;
    const name = String(row.name ?? legend[si] ?? (seriesRows.length === 1 ? (title || '数据') : `系列${si + 1}`));
    const data: ChartSeries[] = [];
    dataArr.forEach((v, di) => {
      if (Array.isArray(v)) {
        const label = String(v[0] ?? labels[di] ?? `#${di + 1}`);
        const value = chartNumber(v[1]);
        if (Number.isFinite(value)) data.push({ label, value });
        return;
      }
      if (v && typeof v === 'object') {
        const cell = v as Record<string, unknown>;
        const label = String(cell.name ?? cell.label ?? labels[di] ?? `#${di + 1}`);
        const value = chartNumber(cell.value);
        if (Number.isFinite(value)) data.push({ label, value });
        return;
      }
      const value = chartNumber(v);
      if (Number.isFinite(value)) data.push({ label: labels[di] ?? `#${di + 1}`, value });
    });
    if (data.length === 0) return;
    multi.push({ name, data });
    // pie renders one ring — flatten every series entry into the flat shape.
    if (type === 'pie') flat.push(...data);
  });

  if (multi.length === 0) return null;
  if (type === 'pie') return { type, title, unit, data: flat };
  return {
    type,
    title,
    unit,
    data: multi.map((s) => ({ label: s.data[0]?.label ?? '', value: s.data[0]?.value ?? 0 })),
    series: multi,
  };
}

/**
 * Parse the JSON form of a chart payload into a ChartSpec. Throws 'chart …'
 * errors for schema violations (missing data array, no numeric rows, bad row)
 * so the caller can tell "not JSON" from "wrong chart schema".
 */
function chartSpecFromJson(raw: unknown): ChartSpec {
  const obj = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw as Record<string, unknown> : {};
  // echarts-native payloads carry the chart type on series[0].type instead of
  // the top level — accept it when `type` is absent.
  const seriesRows = Array.isArray(obj.series) ? obj.series : null;
  const seriesType = seriesRows && seriesRows[0] && typeof seriesRows[0] === 'object'
    ? (seriesRows[0] as Record<string, unknown>).type
    : undefined;
  const rawType = String(obj.type ?? seriesType ?? 'bar').toLowerCase();
  const type = normalizeChartType(rawType);
  const title = String(obj.title ?? '');
  const unit = String(obj.unit ?? '');
  const dataValue = Array.isArray(raw) ? raw : obj.data;

  // Hierarchy charts accept `data` as a single root node object as well as an
  // array, so the array gate below is skipped for them.
  if (type === 'tree' || type === 'treemap' || type === 'sunburst') {
    const root = Array.isArray(dataValue) ? hierarchyFromJson(dataValue, title) : hierarchyNodeFromJson(dataValue);
    if (!root) throw new Error('chart needs at least one data row');
    if (type !== 'tree') fillHierarchyValues(root);
    return { type, title, unit, data: [], tree: root };
  }

  const arr = dataValue;
  if (!Array.isArray(arr)) {
    // No flat `data` array: try the series / echarts-native shape before
    // rejecting the payload outright. (Hierarchy charts returned above.)
    const fromSeries = chartSpecFromSeriesJson(obj, type, title, unit);
    if (fromSeries) return fromSeries;
    throw new Error('chart JSON needs a data array');
  }

  if (type === 'scatter') {
    // Optional multi-series form: { type, series: [{ name, data: [[x,y],…] }] }.
    const seriesRows = Array.isArray(obj.series) ? obj.series : null;
    if (seriesRows) {
      const scatter = seriesRows.map((s) => {
        const row = (s && typeof s === 'object') ? s as Record<string, unknown> : {};
        const points = Array.isArray(row.data) ? parseJsonScatterPoints(row.data) : [];
        return { name: String(row.name ?? '系列'), points };
      }).filter((s) => s.points.length > 0);
      if (scatter.length === 0) throw new Error('chart needs at least one data row');
      return { type, title, unit, data: scatter.flatMap((s) => s.points.map((p) => ({ label: p.name, value: p.value[1] }))), scatter };
    }
    const points = parseJsonScatterPoints(arr);
    if (points.length === 0) throw new Error('chart needs at least one data row');
    return {
      type, title, unit,
      data: points.map((p) => ({ label: p.name, value: p.value[1] })),
      scatter: [{ name: '数据', points }],
    };
  }

  if (type === 'kline') {
    // Each row is [date, open, close, low, high] (or an object with those keys).
    const rows = arr.map((r) => {
      if (Array.isArray(r)) {
        const nums = r.slice(1, 5).map((v) => chartNumber(v));
        return nums.every(Number.isFinite) ? { date: String(r[0] ?? ''), value: [nums[0], nums[1], nums[2], nums[3]] as [number, number, number, number] } : null;
      }
      if (r && typeof r === 'object') {
        const row = r as Record<string, unknown>;
        const nums = [row.open, row.close, row.low, row.high].map((v) => chartNumber(v));
        return nums.every(Number.isFinite) ? { date: String(row.date ?? row.label ?? ''), value: [nums[0], nums[1], nums[2], nums[3]] as [number, number, number, number] } : null;
      }
      return null;
    }).filter((r): r is NonNullable<typeof r> => r !== null && r.date !== '');
    if (rows.length === 0) throw new Error('chart needs at least one data row');
    return { type, title, unit, data: rows.map((r) => ({ label: r.date, value: r.value[3] })), ohlc: rows };
  }

  if (type === 'radar') {
    const indicators = Array.isArray(obj.indicators) ? obj.indicators.map((v) => String(v)).filter(Boolean) : [];
    const rows = arr.map((r, i) => {
      if (Array.isArray(r)) {
        const values = r.slice(1).map((v) => chartNumber(v));
        return values.some(Number.isFinite) ? { name: String(r[0] ?? `#${i + 1}`), value: values } : null;
      }
      if (r && typeof r === 'object') {
        const row = r as Record<string, unknown>;
        const values = Array.isArray(row.value) ? row.value.map((v) => chartNumber(v)) : [];
        return values.some(Number.isFinite) ? { name: String(row.name ?? `#${i + 1}`), value: values } : null;
      }
      return null;
    }).filter((r): r is NonNullable<typeof r> => r !== null);
    if (rows.length === 0) throw new Error('chart needs at least one data row');
    const len = Math.max(...rows.map((r) => r.value.length));
    const finalIndicators = indicators.length >= len ? indicators.slice(0, len) : Array.from({ length: len }, (_, i) => indicators[i] ?? `维度${i + 1}`);
    return { type, title, unit, data: rows.map((r) => ({ label: r.name, value: r.value[0] ?? 0 })), indicators: finalIndicators, radarData: rows };
  }

  const data: ChartSeries[] = arr.map((r, i) => {
    if (Array.isArray(r)) {
      return { label: String(r[0] ?? `#${i + 1}`), value: chartNumber(r[1]) };
    }
    if (r && typeof r === 'object') {
      const row = r as { label?: unknown; value?: unknown };
      return { label: String(row.label ?? `#${i + 1}`), value: chartNumber(row.value) };
    }
    throw new Error(`bad chart row: ${JSON.stringify(r)}`);
  }).filter((row) => Number.isFinite(row.value));
  if (data.length === 0) throw new Error('chart needs at least one data row');
  return { type, title, unit, data };
}

/** Parse JSON scatter points: `[x, y]`, `[name, x, y]`, or `{ name, x, y }`. */
function parseJsonScatterPoints(arr: unknown[]): Array<{ name: string; value: [number, number] }> {
  const points: Array<{ name: string; value: [number, number] }> = [];
  arr.forEach((r, i) => {
    if (Array.isArray(r)) {
      const nums = r.map((v) => chartNumber(v));
      const pair = nums.length === 2 && nums.every(Number.isFinite)
        ? [nums[0], nums[1]]
        : nums.length >= 3 && nums.slice(1, 3).every(Number.isFinite)
          ? [nums[1], nums[2]]
          : null;
      if (pair) points.push({ name: nums.length >= 3 ? String(r[0]) : `#${i + 1}`, value: [pair[0], pair[1]] });
    } else if (r && typeof r === 'object') {
      const row = r as Record<string, unknown>;
      const x = chartNumber(row.x);
      const y = chartNumber(row.y);
      if (Number.isFinite(x) && Number.isFinite(y)) {
        points.push({ name: String(row.name ?? `#${i + 1}`), value: [x, y] });
      }
    }
  });
  return points;
}

/**
 * Build a single ChartNode from a JSON value (object `{name, value?, children?}`
 * or pair `[name, value]`). Returns null when nothing parseable is present.
 */
function hierarchyNodeFromJson(r: unknown): ChartNode | null {
  if (Array.isArray(r)) {
    const value = chartNumber(r[1]);
    if (!Number.isFinite(value)) return null;
    return { name: String(r[0] ?? ''), value };
  }
  if (r && typeof r === 'object') {
    const row = r as Record<string, unknown>;
    const name = String(row.name ?? '');
    if (!name) return null;
    const node: ChartNode = { name };
    const value = chartNumber(row.value);
    if (Number.isFinite(value)) node.value = value;
    if (Array.isArray(row.children)) {
      const children = row.children.map(hierarchyNodeFromJson).filter((c): c is ChartNode => c !== null);
      if (children.length > 0) node.children = children;
    }
    return node;
  }
  return null;
}

/**
 * Build a ChartNode from a JSON data array: either a single root node object or
 * an array of nodes / `[name, value]` pairs (wrapped under a synthetic root).
 * Returns null when nothing parseable is present.
 */
function hierarchyFromJson(arr: unknown[], title: string): ChartNode | null {
  if (arr.length === 0) return null;
  // A single object entry that is not a pair is treated as the root node itself.
  if (arr.length === 1 && !Array.isArray(arr[0]) && arr[0] && typeof arr[0] === 'object') {
    return hierarchyNodeFromJson(arr[0]);
  }
  const nodes = arr.map(hierarchyNodeFromJson).filter((n): n is ChartNode => n !== null);
  if (nodes.length === 0) return null;
  return { name: title || '数据', children: nodes };
}

/**
 * Post-order pass that fills missing values: a parent without a value becomes
 * the sum of its children (leaves without a value default to 1). Needed by
 * treemap / sunburst, which size slices from values.
 */
function fillHierarchyValues(node: ChartNode): number {
  const children = node.children ?? [];
  if (children.length === 0) {
    if (node.value === undefined) node.value = 1;
    return node.value;
  }
  let sum = 0;
  for (const child of children) sum += fillHierarchyValues(child);
  if (node.value === undefined) node.value = sum;
  return node.value;
}

/**
 * Core chart parser: JSON form (with smart repair) then the line DSL. The
 * `meta` out-param reports whether a JSON repair was applied, so the rendered
 * slot can show the "已自动修复" badge (see parseChartSourceWithMeta).
 */
function parseChartSourceCore(source: string, meta: { repaired: boolean; repairedSource?: string }): ChartSpec {
  const trimmed = source.trim();
  if (!trimmed) throw new Error('empty chart source');

  // JSON form. The gate also admits ```-fenced and quote-led text so a fenced
  // JSON payload reaches the repair path instead of falling straight to the
  // line parser (which would fail with a confusing "no data rows" error).
  if (/^[{["`]/.test(trimmed)) {
    try {
      return chartSpecFromJson(JSON.parse(trimmed));
    } catch {
      // Invalid JSON (or a schema-violating payload) — attempt a smart repair
      // (trailing commas / single quotes / unquoted keys / code fences /
      // full-width punctuation / prose wrappers / comments) before the line
      // parser gets a shot. Parse-gated: only accepted if it parses cleanly.
      const repaired = repairJsonSource(trimmed);
      if (repaired.repaired) {
        try {
          const spec = chartSpecFromJson(JSON.parse(repaired.source));
          meta.repaired = true;
          meta.repairedSource = repaired.source;
          return spec;
        } catch { /* repaired payload still rejected → line parser below */ }
      }
    }
  }

  let type: ChartSpec['type'] = 'bar';
  let title = '';
  let unit = '';
  const lines: string[] = [];
  // Untrimmed counterpart of `lines` — the hierarchy parser needs leading
  // whitespace to recover the tree structure (indentation = depth).
  const rawLines: string[] = [];

  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const typeM = line.match(/^type\s*[:=：]\s*(.+)$/i);
    if (typeM) {
      const t = typeM[1].trim().toLowerCase();
      type = normalizeChartType(t);
      continue;
    }
    const titleM = line.match(/^title\s*[:=：]\s*(.+)$/i);
    if (titleM) { title = titleM[1].trim().replace(/^["']|["']$/g, ''); continue; }
    const unitM = line.match(/^unit\s*[:=：]\s*(.+)$/i);
    if (unitM) { unit = unitM[1].trim().replace(/^["']|["']$/g, ''); continue; }
    // Bare type shorthand (`line`, `pie`, …) as its own line — only honored
    // while no data row has been collected yet (the single-series pass below
    // re-checks it against actual parsed rows for the legacy note-first case).
    if (lines.length === 0 && CHART_BARE_TYPE_RE.test(line)) {
      type = normalizeChartType(line);
      continue;
    }
    lines.push(line);
    rawLines.push(rawLine);
  }

  // Last-resort rescue before the line parser gives up: prose-wrapped or
  // fence-wrapped JSON whose first character slipped past the JSON gate above
  // still gets the smart-repair shot (repair extracts the balanced payload).
  const rescueViaRepair = (): ChartSpec | null => {
    const rescued = repairJsonSource(trimmed);
    if (!rescued.repaired) return null;
    try {
      const spec = chartSpecFromJson(JSON.parse(rescued.source));
      meta.repaired = true;
      meta.repairedSource = rescued.source;
      return spec;
    } catch {
      return null;
    }
  };

  if (lines.length === 0) {
    const rescued = rescueViaRepair();
    if (rescued) return rescued;
    throw new Error('chart needs at least one data row');
  }

  // New chart families have their own line shapes, routed before the generic
  // single/multi-series logic (which would misread e.g. kline's 4 OHLC columns
  // as four separate series).
  if (type === 'scatter') return parseScatterLines(type, title, unit, lines);
  if (type === 'kline') return parseKlineLines(type, title, unit, lines);
  if (type === 'radar') return parseRadarLines(type, title, unit, lines);
  if (type === 'tree' || type === 'treemap' || type === 'sunburst') {
    const root = parseHierarchyLines(rawLines, type !== 'tree');
    if (!root) throw new Error('chart needs at least one data row');
    if (type !== 'tree') fillHierarchyValues(root);
    return { type, title, unit, data: [], tree: root };
  }

  // Multi-series: at least two rows with >=2 numeric columns (after the label)
  // render as one series per column — `日期 北京 上海` header + `周一 25 27` rows.
  if (isMultiSeries(lines)) {
    return parseMultiSeries(type, title, unit, lines);
  }

  // Single-series parsing (weather tables, `label value` rows, …).
  const data: ChartSeries[] = [];
  let tableValueIndex: number | null = null;
  for (const line of lines) {
    if (data.length === 0 && CHART_BARE_TYPE_RE.test(line)) {
      type = normalizeChartType(line);
      continue;
    }
    if (line.includes('|')) {
      const headerIndex = parseChartTableHeader(line);
      if (headerIndex !== null) {
        tableValueIndex = headerIndex;
        continue;
      }
      const table = parseChartTableRow(line, tableValueIndex);
      if (table) {
        data.push(table);
        continue;
      }
    }
    // Weather models commonly append units (`25°C`, `25℃`, `25度`) and use
    // full-width punctuation (`周一：25℃`). Keep the unit out of the numeric
    // value while preserving the complete label. A trailing percent or common
    // measurement unit is accepted as well for non-weather charts.
    const m = line.replace(/^(?:[-*•]\s+)/, '').match(
      /^(.*?)[\s,:，：|]+([-+]?(?:\d+(?:\.\d*)?|\.\d+))(?:\s*(?:°\s*[CF]|℃|º[CF]|度|摄氏度|华氏度|%|毫米|mm|km\/?h))?\s*[|,，]?\s*$/i,
    );
    if (!m) continue; // skip malformed lines (headings, notes)
    const value = chartNumber(m[2]);
    if (!Number.isFinite(value)) continue;
    const rawLabel = m[1].trim();
    if (/(?:暂无|无数据|未知|n\/a|na)$/i.test(rawLabel)) continue;
    const label = rawLabel.replace(/^[|"']+|[|"']+$/g, '');
    data.push({ label: label || `#${data.length + 1}`, value });
  }

  if (data.length === 0) {
    const rescued = rescueViaRepair();
    if (rescued) return rescued;
    throw new Error('chart needs at least one data row');
  }
  return { type, title, unit, data };
}

/**
 * Parse the ```chart DSL into a ChartSpec. See parseChartSourceWithMeta for
 * the repair flag. Supported forms:
 *
 *   type: bar | hbar | line | pie        (default bar; `type:` or bare word)
 *   title: …
 *   unit: …
 *   一月 120                              (one `label value` per line; also
 *   二月 180                                accepts `label, 120`, `label:120`,
 *                                           tab-separated, or CSV)
 *
 * Multi-series (line/bar/hbar): a header row plus rows with >=2 numeric
 * columns renders one series per column — the first column is the x label:
 *
 *   日期 北京 上海
 *   周一 25 27
 *   周二 26 28
 *
 * The same shape works as a markdown table (`| 日期 | 北京 | 上海 |`), CSV,
 * or tab-separated rows; without a header the series fall back to
 * `系列1/系列2/…`. A JSON payload (`{ "type": "pie", "data": [["a",1],…] }`)
 * is also accepted — slightly broken JSON (trailing commas, single quotes,
 * unquoted keys, fences, full-width punctuation) is repaired automatically.
 * Throws on unparseable input.
 */
export function parseChartSource(source: string): ChartSpec {
  return parseChartSourceCore(source, { repaired: false });
}

/**
 * Like parseChartSource, but also reports whether a JSON repair was applied
 * and, when it was, the repaired source string (the badge's diff view needs
 * both the original and the repaired payload).
 */
export function parseChartSourceWithMeta(source: string): { spec: ChartSpec; repaired: boolean; repairedSource?: string } {
  const meta: { repaired: boolean; repairedSource?: string } = { repaired: false };
  const spec = parseChartSourceCore(source, meta);
  return { spec, repaired: meta.repaired, repairedSource: meta.repairedSource };
}

const CHART_BARE_TYPE_RE = /^(bar|hbar|horizontal\s*bar|line|pie|area|scatter|散点图?|kline|candlestick|candle|k线图?|蜡烛图?|radar|雷达图?|tree|树(形)?图?|treemap|矩形树图?|sunburst|旭日图?|柱状图?|横向柱状图?|折线图?|饼图)$/i;

function isNumericToken(token: string): boolean {
  return Number.isFinite(chartNumber(token));
}

interface MultiRow {
  label: string;
  values: number[];
  /** Every cell/column token of the row — used to match a header's column count. */
  cells: string[];
}

/**
 * A multi-series data row: a label plus >=2 numeric columns. Table/CSV/TSV use
 * `label v1 v2` separators (pipes, commas, tabs, colons); the whitespace form
 * treats the trailing pure-number tokens as the columns (`周一 25 27`). Returns
 * null for single-value rows, header rows, and malformed lines.
 */
function parseMultiRow(line: string): MultiRow | null {
  let cells: string[];
  if (line.includes('|')) {
    cells = line.split('|').map((c) => c.trim()).filter(Boolean);
  } else if (/[\t,，:：]/.test(line)) {
    cells = line.split(/[\t,，:：]+/).map((s) => s.trim()).filter(Boolean);
  } else {
    const parts = line.split(/\s+/).filter(Boolean);
    const values: number[] = [];
    // Collect trailing numeric tokens as values, but always keep the first
    // token as the row label — a line like `2024 10 20` means x=2024, not a
    // numeric column. Matches the single-series `label value` semantics.
    let i = parts.length;
    while (i > 1 && isNumericToken(parts[i - 1])) {
      values.unshift(chartNumber(parts[i - 1]));
      i--;
    }
    if (values.length < 2) return null;
    return { label: parts.slice(0, i).join(' '), values, cells: parts };
  }
  if (cells.length < 3) return null;
  const values = cells.slice(1).map((c) => chartNumber(c));
  if (values.some((v) => !Number.isFinite(v))) return null;
  return { label: cells[0], values, cells };
}

/** True when at least two lines carry >=2 numeric columns — the chart is multi-series. */
function isMultiSeries(lines: string[]): boolean {
  let count = 0;
  for (const line of lines) {
    if (parseMultiRow(line)) count++;
  }
  return count >= 2;
}

/** Split a possible header line into cells (pipes, tabs, commas, or spaces). */
function splitHeaderCells(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  if (line.includes('|')) return line.split('|').map((c) => c.trim()).filter(Boolean);
  return line.split(/[\t,，:：\s]+/).filter(Boolean);
}

function parseMultiSeries(
  type: ChartSpec['type'],
  title: string,
  unit: string,
  lines: string[],
): ChartSpec {
  // A bare type line that slipped past collection (note-first sources) still wins.
  if (lines[0] && CHART_BARE_TYPE_RE.test(lines[0])) {
    type = normalizeChartType(lines[0]);
  }
  const rows: Array<{ label: string; values: number[] }> = [];
  let names: string[] | null = null;
  const isSeparatorRow = (l: string): boolean => {
    const cells = l.includes('|') ? l.split('|').map((x) => x.trim()).filter(Boolean) : [];
    return cells.length > 0 && cells.every((x) => /^:?-{2,}:?$/.test(x));
  };
  for (let i = 0; i < lines.length; i++) {
    const row = parseMultiRow(lines[i]);
    if (row) {
      rows.push(row);
      continue;
    }
    // A non-data FIRST line with the same column count as the following data
    // row is the header (series names). Skip separator rows (`---`) and notes
    // to find the first real data row. Other non-data lines are notes.
    if (names === null && rows.length === 0 && i < lines.length - 1 && !CHART_BARE_TYPE_RE.test(lines[i])) {
      const cells = splitHeaderCells(lines[i]);
      let next: MultiRow | null = null;
      for (let j = i + 1; j < lines.length; j++) {
        if (!isSeparatorRow(lines[j])) {
          next = parseMultiRow(lines[j]);
          if (next) break;
        }
      }
      if (cells && next && cells.length >= 3 && cells.length === next.cells.length
          && cells.slice(1).every((c) => !isNumericToken(c))
          && !cells.every((c) => /^:?-{2,}:?$/.test(c))) {
        names = cells.slice(1);
        continue;
      }
    }
  }
  if (rows.length === 0) throw new Error('chart needs at least one data row');
  // Row-series (transposed wide table): with NO header row, models naturally
  // write weather-style data as one row PER SERIES with equal-length value
  // lists (`最低温 8 9 8 7 9 7 4` / `最高温 14 18 18 19 12 16 16`). Reading
  // that as column-series produced 7 ghost lines of 2 points each (2026-11-03
  // real-machine case session_1793706272041_1). With a header the column
  // reading is explicit; without one, equal-length (>=3) value rows unambiguously
  // mean row-per-series. Two-value rows stay column-series (`2024 10 20` =
  // x-label years, `周一 25 27` = 2 unnamed columns).
  if (names === null && rows.length >= 2) {
    const lens = rows.map((r) => r.values.length);
    if (lens.every((l) => l === lens[0]) && lens[0] >= 3) {
      return {
        type,
        title,
        unit,
        data: rows.map((r) => ({ label: r.label, value: r.values[0] ?? 0 })),
        series: rows.map((r) => ({
          name: r.label,
          data: r.values.map((v, i) => ({ label: `#${i + 1}`, value: v })),
        })),
      };
    }
  }
  const seriesCount = Math.max(...rows.map((r) => r.values.length));
  const seriesNames = names !== null && names.length >= seriesCount
    ? names.slice(0, seriesCount)
    : Array.from({ length: seriesCount }, (_, i) => `系列${i + 1}`);
  return {
    type,
    title,
    unit,
    data: rows.map((r) => ({ label: r.label, value: r.values[0] ?? 0 })),
    series: seriesNames.map((name, si) => ({
      name,
      data: rows.map((r) => ({ label: r.label, value: Number.isFinite(r.values[si]) ? r.values[si] : 0 })),
    })),
  };
}

// ── Scatter / kline / radar / hierarchy line-DSL parsers ──

/** Split a DSL line into cells (pipes, commas, colons, tabs, or whitespace). */
function chartCells(line: string): string[] {
  if (line.includes('|')) return line.split('|').map((c) => c.trim()).filter(Boolean);
  return line.split(/[\t,，:：\s]+/).map((s) => s.trim()).filter(Boolean);
}

/**
 * Scatter DSL: one point per line as `name x y` (or bare `x y`). Multi-series
 * scatter uses the JSON form. Points get an auto `#n` name when absent.
 */
function parseScatterLines(type: ChartSpec['type'], title: string, unit: string, lines: string[]): ChartSpec {
  const points: Array<{ name: string; value: [number, number] }> = [];
  for (const rawLine of lines) {
    if (CHART_BARE_TYPE_RE.test(rawLine)) continue;
    const cells = chartCells(rawLine);
    const nums = cells.map((c) => chartNumber(c));
    const x = nums[nums.length - 2];
    const y = nums[nums.length - 1];
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    const name = cells.slice(0, -2).join(' ').trim() || `#${points.length + 1}`;
    points.push({ name, value: [x, y] });
  }
  if (points.length === 0) throw new Error('chart needs at least one data row');
  return {
    type, title, unit,
    data: points.map((p) => ({ label: p.name, value: p.value[1] })),
    scatter: [{ name: '数据', points }],
  };
}

/**
 * K-line DSL: a header (`日期 开盘 收盘 最低 最高`) plus one OHLC row per date.
 * Column order is OPEN CLOSE LOW HIGH to match echarts candlestick data items.
 */
function parseKlineLines(type: ChartSpec['type'], title: string, unit: string, lines: string[]): ChartSpec {
  const rows: Array<{ date: string; value: [number, number, number, number] }> = [];
  for (const rawLine of lines) {
    if (CHART_BARE_TYPE_RE.test(rawLine)) continue;
    const cells = chartCells(rawLine);
    if (cells.length < 5) continue;
    const nums = cells.slice(1, 5).map((c) => chartNumber(c));
    if (!nums.every(Number.isFinite)) continue; // header / separator rows
    rows.push({ date: cells[0], value: [nums[0], nums[1], nums[2], nums[3]] });
  }
  if (rows.length === 0) throw new Error('chart needs at least one data row');
  return {
    type, title, unit,
    data: rows.map((r) => ({ label: r.date, value: r.value[3] })),
    ohlc: rows,
  };
}

/**
 * Radar DSL: optional `indicators: 速度 攻击 防御` line (or a header row of
 * indicator names) plus one series row per line: `名称 v1 v2 v3 …`.
 */
function parseRadarLines(type: ChartSpec['type'], title: string, unit: string, lines: string[]): ChartSpec {
  let indicators: string[] = [];
  const rows: Array<{ name: string; value: number[] }> = [];
  for (const rawLine of lines) {
    if (CHART_BARE_TYPE_RE.test(rawLine)) continue;
    const im = rawLine.match(/^indicators\s*[:=：]\s*(.+)$/i);
    if (im) {
      indicators = chartCells(im[1]);
      continue;
    }
    const cells = chartCells(rawLine);
    const nums = cells.slice(1).map((c) => chartNumber(c));
    if (nums.length > 0 && nums.every(Number.isFinite)) {
      rows.push({ name: cells[0] || `#${rows.length + 1}`, value: nums });
      continue;
    }
    // Header row: >=2 cells, no numeric cells → indicator names (if not set yet).
    if (indicators.length === 0 && cells.length >= 2 && cells.every((c) => !Number.isFinite(chartNumber(c)))) {
      indicators = cells;
    }
  }
  if (rows.length === 0) throw new Error('chart needs at least one data row');
  const len = Math.max(...rows.map((r) => r.value.length));
  const finalIndicators = indicators.length >= len ? indicators.slice(0, len) : Array.from({ length: len }, (_, i) => indicators[i] ?? `维度${i + 1}`);
  return {
    type, title, unit,
    data: rows.map((r) => ({ label: r.name, value: r.value[0] ?? 0 })),
    indicators: finalIndicators,
    radarData: rows,
  };
}

/**
 * Hierarchical DSL (tree / treemap / sunburst): indentation defines depth —
 * each 2-space indent (or a `- ` / `* ` bullet) drops one level. The first
 * line is the root. For treemap / sunburst a trailing number on a line becomes
 * the node's value (`  电子 500`). Returns the root node, or null when empty.
 */
function parseHierarchyLines(lines: string[], withValues: boolean): ChartNode | null {
  const stack: Array<{ node: ChartNode; depth: number }> = [];
  let root: ChartNode | null = null;
  for (const rawLine of lines) {
    if (CHART_BARE_TYPE_RE.test(rawLine) && stack.length === 0) continue;
    const indent = rawLine.match(/^\s*/)?.[0].length ?? 0;
    const depth = Math.round(indent / 2);
    let text = rawLine.trim().replace(/^[-*•]\s*/, '');
    if (!text) continue;
    let node: ChartNode = { name: text };
    if (withValues) {
      const m = text.match(/^(.*?)[\s,:，：|]+([-+]?(?:\d+(?:\.\d*)?|\.\d+))\s*$/);
      if (m) {
        const value = Number(m[2]);
        if (Number.isFinite(value)) {
          node = { name: m[1].trim() || text, value };
        }
      }
    }
    if (!root) {
      root = node;
      stack.push({ node, depth });
      continue;
    }
    while (stack.length > 0 && stack[stack.length - 1].depth >= depth) stack.pop();
    const parent = stack.length > 0 ? stack[stack.length - 1].node : root;
    (parent.children ??= []).push(node);
    stack.push({ node, depth });
  }
  return root;
}

function chartNumber(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : Number.NaN;
  if (typeof value !== 'string') return Number.NaN;
  const normalized = value.trim().replace(/，/g, ',');
  const match = normalized.match(
    /^[-+]?(?:(?:\d{1,3}(?:,\d{3})+)|\d+)(?:\.\d+)?\s*(?:°\s*[CF]|℃|º[CF]|度|摄氏度|华氏度|%|毫米|mm|km\/?h)?$/i,
  );
  return match ? Number(normalized.replace(/,/g, '').replace(/\s*(?:°\s*[CF]|℃|º[CF]|度|摄氏度|华氏度|%|毫米|mm|km\/?h)$/i, '')) : Number.NaN;
}

function chartTableCells(line: string): string[] {
  return line.split('|').map((cell) => cell.trim()).filter(Boolean);
}

function parseChartTableHeader(line: string): number | null {
  if (!line.includes('|')) return null;
  const cells = chartTableCells(line);
  const index = cells.findIndex((cell) => /(?:气温|温度|平均.*温|最高温|最低温|temperature|temp)/i.test(cell));
  return index >= 0 ? index : null;
}

function parseChartTableRow(line: string, preferredValueIndex: number | null): ChartSeries | null {
  if (!line.includes('|')) return null;
  const cells = chartTableCells(line);
  if (cells.length < 2 || cells.every((cell) => /^:?-{2,}:?$/.test(cell))) return null;
  const valueIndex = preferredValueIndex === null
    ? cells.length - 1
    : preferredValueIndex;
  if (valueIndex <= 0 || valueIndex >= cells.length) return null;
  const value = chartNumber(cells[valueIndex]);
  if (!Number.isFinite(value)) return null;
  const label = cells.slice(0, valueIndex).join(' / ').replace(/^[:：-]+|[:：-]+$/g, '').trim();
  return { label: label || `#${valueIndex}`, value };
}

function normalizeChartType(t: string): ChartSpec['type'] {
  if (/^(hbar|horizontal|横向柱状|条形)/i.test(t)) return 'hbar';
  if (/^(line|折线)/i.test(t)) return 'line';
  if (/^(pie|饼)/i.test(t)) return 'pie';
  if (/^(scatter|散点)/i.test(t)) return 'scatter';
  if (/^(kline|candle|k线|蜡烛)/i.test(t)) return 'kline';
  if (/^(radar|雷达)/i.test(t)) return 'radar';
  if (/^(treemap|矩形树图)/i.test(t)) return 'treemap';
  if (/^(sunburst|旭日)/i.test(t)) return 'sunburst';
  if (/^(tree|树)/i.test(t)) return 'tree';
  return 'bar';
}

/**
 * Fill every unprocessed `.chart-slot`'s target with an echarts SVG chart.
 * Lazily loads the echarts module (its own ~400KB chunk) so the first chart in
 * a session pays one small import while startup stays untouched. Parse errors
 * are synchronous; import/render failures surface the standard error state.
 */
let echartsChartMod: typeof import('./echartsChart') | null = null;

async function ensureEchartsChart(): Promise<typeof import('./echartsChart')> {
  if (!echartsChartMod) {
    try {
      echartsChartMod = await withTimeout(import('./echartsChart'));
    } catch {
      // A failed FETCH is not cached, so the one-shot retry heals transient
      // network/protocol hiccups. A module whose evaluation THREW is
      // different: ESM keeps it errored and every re-import rejects with the
      // same error without re-running it — the old echarts cross-chunk TDZ
      // ("Cannot access 'or' before initialization") failed both attempts,
      // which is why this retry never healed it and the fix had to happen at
      // the chunking level (single echarts vendor chunk in vite.config.ts).
      echartsChartMod = await withTimeout(import('./echartsChart'));
    }
  }
  return echartsChartMod;
}

async function renderChartNodes(container: HTMLElement): Promise<void> {
  const slots = Array.from(container.querySelectorAll<HTMLElement>('.chart-slot:not([data-processed])'))
    .filter((slot) => !streamFenceOpen(slot));
  if (slots.length === 0) return;
  const attempts = slots.map((slot) => ({ slot, version: nextDiagramRenderVersion(slot) }));

  // Commit the loading state, then yield two frames so the slot is laid out
  // before echarts init. Without the yield, echarts can measure a 0/100px
  // container width when a chart is rendered synchronously right after its DOM
  // is inserted (session restore, retry) — the SVG then comes out distorted
  // and the PNG export inherits the wrong dimensions.
  for (const { slot, version } of attempts) {
    if (!isCurrentDiagramRender(slot, version)) continue;
    slot.setAttribute('data-processed', 'true');
    setDiagramState(slot, 'loading');
  }
  await new Promise<void>((resolve) => {
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    } else {
      setTimeout(resolve, 0);
    }
  });

  let mod: typeof import('./echartsChart');
  try {
    mod = await ensureEchartsChart();
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    console.error('[pure] chart module load failed:', err);
    for (const { slot, version } of attempts) {
      if (!isCurrentDiagramRender(slot, version)) continue;
      // 重试按钮保留：ensure* 内部的二次 re-import 已消化纯 fetch 瞬时失败，
      // 走到这里仍可能是「两次都是网络失败」（未求值、晚点重试能好）——chart
      // 槽没有地图那种常驻刷新钮，这张重试卡是唯一的自愈入口。求值失败类
      // （ESM 记死，重试重不来）靠重启指引交代出路。
      setDiagramState(slot, 'error', `${t('diagram.loadFailed')}（图表模块）：${detail}。${t('diagram.loadFailedRestart')}`, { retryable: true });
    }
    return;
  }

    for (const { slot, version } of attempts) {
      await yieldFrame(); // 多图分帧:echarts init+setOption 同步阻塞,图间让帧
      await processChartSlot(slot, version, mod);
    }
}

/** One chart slot, parse → cache-or-render → 终态 (claim lives in the batch
 *  header / the dispatcher's claim helper). */
async function processChartSlot(slot: HTMLElement, version: number, mod: typeof import('./echartsChart')): Promise<void> {
  if (!isCurrentDiagramRender(slot, version)) return;
  const target = slot.querySelector<HTMLElement>('.chart-target');
  if (!target) {
    setDiagramState(slot, 'error', t('diagram.missingTarget'));
    return;
  }
  // ── 解析段 ── 解析失败是确定性的（重 parse 永远同一段 raw）：按错误类给
  // 出路，不给假重试按钮。分类见 classifyChartFailure——截断/缺数据/乱码/
  // 格式各自的文案与处置不同，用户报告的「重试点不通」主因就是这一段。
  const raw = diagramRawOf(slot);
  let spec: ChartSpec;
  let repaired = false;
  let repairedSource: string | undefined;
  try {
    const parsed = parseChartSourceWithMeta(raw);
    spec = parsed.spec;
    repaired = parsed.repaired;
    repairedSource = parsed.repairedSource;
  } catch (err) {
    if (!isCurrentDiagramRender(slot, version)) return;
    const failure = classifyChartFailure(raw, err);
    setDiagramState(slot, 'error', failure.message, { retryable: false });
    return;
  }
  try {
    // 渲染缓存命中(同 mermaid/puml):echarts init+setOption 是主线程同步
    // 开销,冷会话恢复逐图重跑;命中直接复用上次渲染的 SVG(存入时已
    // viewBox 化,CSS 的 100% 强制尺寸下不变形;id 已去重防 defs 引用串图)。
    // 命中前先验适配:缓存的 viewBox 烙着「上次渲染时容器」的宽高比,回放
    // 容器宽度不同(会话恢复/侧栏开合/窗口尺寸)时直接插会挤压变形或在
    // overflow:hidden 下裁掉——比例不符或槽位还测不出尺寸就当 miss 走真
    // 渲染(mountEchart 的 ResizeObserver 会在布局落地后重适配)。
    const cacheKey = diagramCacheKey('chart', raw);
    const cachedChart = lookupDiagramSvg(cacheKey);
    if (cachedChart !== undefined && cachedChartFits(cachedChart, target)) {
      if (!isCurrentDiagramRender(slot, version)) return;
      // 缓存替换前显式回收在册实例（innerHTML 清空不解除 echarts 注册）。
      mod.disposeChartTarget(target);
      target.innerHTML = dedupeSvgIds(cachedChart);
      if (repaired && repairedSource) markDiagramRepaired(slot, repairedSource);
      setDiagramState(slot, 'preview');
      return;
    }
    mod.renderEchartInto(target, spec);
    if (!isCurrentDiagramRender(slot, version)) return;
    cacheChartSvg(target, cacheKey);
    if (repaired && repairedSource) markDiagramRepaired(slot, repairedSource);
    setDiagramState(slot, 'preview');
  } catch (err) {
    if (!isCurrentDiagramRender(slot, version)) return;
    // 渲染段（parse 已过）：buildChartOption 的确定性数据错（pie 全零等）
    // 按类给确定性出路；echarts 内部错按用户定调同样不给重试按钮——实例
    // 泄漏已闭环、重开/主题切换都会重水合，出路写在文案里。
    const detail = err instanceof Error ? err.message : String(err);
    const failure = classifyChartFailure(raw, err, 'render');
    if (failure.kind === 'render') console.error('[pure] chart render failed:', detail);
    setDiagramState(slot, 'error', failure.message);
  }
}

/**
 * 图表失败分类（2026-11-17 偶发图挂死+重试点不通的判例刀）：重试按钮只在
 * 「重跑真的可能好」的失败类上出现；确定性失败按类给具体的出路文案，不再
 * 一个「重试」包打天下（真机判例：重试被连环点击无成效，与地图 parse 同病）。
 *
 * 类别 → retryable → 出路：
 *  - empty     数据内容为空           → 不可重试，让模型补数据
 *  - truncated 数据没下载完全/生成被截断 → 不可重试，让模型续写或重出
 *  - missing   有内容但没有可绘制数值   → 不可重试，让模型补数据
 *  - encoding  乱码（修复层已尽力）     → 不可重试，让模型重出
 *  - format    格式不对（修复层已尽力） → 不可重试，查看数据核对
 *  - render    渲染器内部错（parse 已过）→ 错误卡不带重试（2026-11-17 用户定调：
 *              没渲染出来的错误卡一律不给重试钮）；实例回收已闭环，重开/主题
 *              切换重水合即自愈
 *  - module    模块加载失败            → 错误卡带重试（fetch 失败不缓存，重试是
 *              唯一自愈入口；chart 槽没有常驻刷新钮），带重启指引
 *
 * 截断判定（跨引擎稳）：JSON 报错文案各异，但「写了一半的 JSON」有个结构性
 * 特征——串尾括号深度不闭合。忽略字符串字面量地扫一遍 {}[] 深度即可，不依赖
 * 任何引擎的错误措辞。
 */
export type ChartFailureClass = 'empty' | 'truncated' | 'missing' | 'format' | 'encoding' | 'render' | 'module';

export function classifyChartFailure(
  source: string,
  err: unknown,
  phase: 'parse' | 'render' = 'parse',
): {
  kind: ChartFailureClass;
  retryable: boolean;
  message: string;
} {
  const raw = err instanceof Error ? err.message : String(err);
  // 渲染段：buildChartOption（纯函数，echarts init 之前）的确定性抛错照样
  // 落在渲染段 try 里——pie 全零这类「数据类」失败在渲染段抓到，按类给
  // 出路；其余（echarts init/setOption 内部）才是真瞬时，重试有效。
  if (phase === 'render') {
    if (raw.includes('pie chart needs positive values') || raw.includes('chart needs at least one data row')) {
      return { kind: 'missing', retryable: false, message: `${t('diagram.chartMissing')} ${t('diagram.retryFutile')}` };
    }
    return { kind: 'render', retryable: true, message: `${t('diagram.renderFailed')}（${raw}）` };
  }
  if (raw.includes('empty chart source')) {
    return { kind: 'empty', retryable: false, message: `${t('diagram.chartEmptySource')}。${t('diagram.retryFutile')}` };
  }
  // 乱码排在截断之前：FFFD 是更特异的损坏信号——断引号型乱码会让字符串
  // 字面量永不闭合，括号/引号深度的结构判定整体失真，按截断报会误导
  // （真机预检判例：断引号乱码 fixture 被判 truncated）。
  if (source.includes('�')) {
    return { kind: 'encoding', retryable: false, message: `${t('diagram.chartEncoding')} ${t('diagram.retryFutile')}` };
  }
  // 截断判定必须排在错误消息匹配之前：截断的 JSON 会掉进兜底的行解析器、
  // 最终抛的是「缺数据行」——错误措辞会说谎，括号深度的结构信号不会。
  if (jsonTailIsOpen(source)) {
    return { kind: 'truncated', retryable: false, message: `${t('diagram.chartTruncated')}` };
  }
  if (raw.includes('chart needs at least one data row')) {
    return { kind: 'missing', retryable: false, message: `${t('diagram.chartMissing')} ${t('diagram.retryFutile')}` };
  }
  return { kind: 'format', retryable: false, message: `${t('diagram.chartParseFailed')} ${t('diagram.retryFutile')}` };
}

/** JSON 括号深度判定（忽略字符串字面量与转义）：>0 即「写了一半」。 */
function jsonTailIsOpen(source: string): boolean {
  const s = source.trim();
  if (!s.startsWith('{') && !s.startsWith('[')) return false;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{' || ch === '[') depth++;
    else if (ch === '}' || ch === ']') depth--;
  }
  return depth > 0 || inString;
}

// ── Paint (```paint) ──
// Static geometric illustration drawn by pure's own canvas renderer
// (paintCanvas.ts, statically imported — no lazy chunk needed). Same skeleton
// as renderChartNodes: claim the slot, yield two frames, parse → draw →
// preview; a parse failure lands in the slot's error card with retry.

async function renderPaintNodes(container: HTMLElement): Promise<void> {
  const slots = Array.from(container.querySelectorAll<HTMLElement>('.paint-slot:not([data-processed])'))
    .filter((slot) => !streamFenceOpen(slot));
  if (slots.length === 0) return;
  const attempts = slots.map((slot) => ({ slot, version: nextDiagramRenderVersion(slot) }));

  for (const { slot, version } of attempts) {
    if (!isCurrentDiagramRender(slot, version)) continue;
    slot.setAttribute('data-processed', 'true');
    setDiagramState(slot, 'loading');
    // Pre-shape the loading card to the finished aspect ratio so the reveal
    // doesn't jump from the generic square to a wide canvas.
    try {
      const { spec } = parsePaintSource(diagramRawOf(slot));
      slot.style.setProperty('--paint-aspect', `${spec.width} / ${spec.height}`);
    } catch {
      /* parse fails → error card later; keep the default geometry */
    }
  }
  await new Promise<void>((resolve) => {
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    } else {
      setTimeout(resolve, 0);
    }
  });

  for (const { slot, version } of attempts) {
    await processPaintSlot(slot, version);
  }
}

/** One paint slot, parse → draw → 终态 (claim + aspect pre-shaping live in
 *  the batch header / the dispatcher's claim helper). */
async function processPaintSlot(slot: HTMLElement, version: number): Promise<void> {
  if (!isCurrentDiagramRender(slot, version)) return;
  const target = slot.querySelector<HTMLElement>('.paint-target');
  if (!target) {
    setDiagramState(slot, 'error', t('diagram.missingTarget'));
    return;
  }
  try {
    const { spec, repaired, repairedSource } = parsePaintSource(diagramRawOf(slot));
    renderPaintInto(target, spec);
    if (!isCurrentDiagramRender(slot, version)) return;
    if (repaired && repairedSource) markDiagramRepaired(slot, repairedSource);
    setDiagramState(slot, 'preview');
  } catch (err) {
    if (!isCurrentDiagramRender(slot, version)) return;
    const raw = err instanceof Error ? err.message : String(err);
    const msg = raw.startsWith('paint 数据需要是一个 JSON 对象') ? t('paint.parseFailed')
      : raw.startsWith('paint 绘图内容为空') ? t('paint.empty')
      : t('diagram.renderFailed');
    setDiagramState(slot, 'error', msg);
  }
}

// ── Leaflet maps (```map) ──
// A ```map fenced block carries a JSON payload (markers / route / center) and
// renders as an interactive map. Dedicated slot (not diagram-slot) because the
// map is a live DOM widget, not a rasterizable image — no PNG export / popup
// viewer, just a canvas + a "view data" toggle. Lazy-loaded via leafletMap.ts.

function mapSlot(source: string): string {
  return `<div class="map-slot" data-map-state="loading" data-map-raw="${attr(encodeRawAttr(source))}">` +
    `<div class="map-toolbar">` +
      `<span class="map-toolbar-title">${esc(t('map.title'))}</span>` +
      `<div class="map-toolbar-actions">` +
        `<button type="button" class="map-refresh" title="${attr(t('map.refresh'))}" aria-label="${attr(t('map.refresh'))}">${esc(t('map.refresh'))}</button>` +
        `<button type="button" class="map-source-toggle" title="${attr(t('map.sourceToggle'))}" aria-label="${attr(t('map.sourceToggle'))}">${esc(t('map.sourceToggle'))}</button>` +
        `<button type="button" class="map-expand" title="${attr(t('map.expand'))}" aria-label="${attr(t('map.expand'))}">${esc(t('map.expand'))}</button>` +
      `</div>` +
    `</div>` +
    `<div class="map-loading" role="status" aria-live="polite">` +
      `<span class="diagram-loading-visual" aria-hidden="true"><span class="loading-sun">${'<i></i>'.repeat(12)}</span></span>` +
      `<span class="diagram-loading-label">${esc(t('map.loading'))}</span>` +
    `</div>` +
    `<div class="map-canvas-wrap">` +
      `<div class="map-canvas"></div>` +
      `<button type="button" class="map-expand-hint" aria-label="${attr(t('map.expand'))}">` +
        `<span class="map-expand-hint-inner">` +
          `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h6v6"/><path d="M9 21H3v-6"/><path d="M21 3l-7 7"/><path d="M3 21l7-7"/></svg>` +
          `<span>${esc(t('map.expand'))}</span>` +
        `</span>` +
      `</button>` +
    `</div>` +
    `<div class="map-route-warning" role="alert" aria-live="polite"></div>` +
    `<div class="map-error" role="alert"></div>` +
    `<pre class="map-source"><code class="hljs language-json">${esc(source)}</code></pre>` +
    `</div>`;
}

function mapRawOf(slot: HTMLElement): string {
  return slot.querySelector<HTMLElement>('.map-source code')?.textContent
    ?? slot.getAttribute('data-map-raw')
    ?? '';
}

// ── HTML escape-hatch card (```html, W4-3) ──
// 呈现逃生舱：枚举 DSL（chart/map/paint/svg/mermaid/puml）都表达不了的可视
// 化，模型直出任意 HTML/JS。独立形态 slot（同 map-slot 模式，不进 diagram-slot
// 管线）：无重依赖、无 retry——hydration 只做「落盘 → asset:// iframe 加载」。
// iframe 为什么 hydration 时才造：DOMPurify 会剥模板里的 iframe；而所有活组件
// 都是 sanitize 之后才挂 DOM，这条路径已经过全量回归。为什么走 asset:// 而不
// 是 srcdoc/blob:：宿主文档的 CSP script-src（'self'）会沿 srcdoc/blob 继承、
// 拦掉卡里的 inline script；asset protocol 加载的是独立文档、无 CSP 头，卡里
// 的任意 JS 才跑得起来（与 GeneratedImage 的 img-src asset:// 同一套基建）。
// sandbox="allow-scripts"：卡与宿主本来就异 origin（asset.localhost），不给
// same-origin 就无法触碰宿主 DOM——这是渲染正确性需要的隔离，不是安全加固。

function htmlCardSlot(source: string): string {
  return `<div class="html-slot" data-html-state="loading" data-html-raw="${attr(encodeRawAttr(source))}">` +
    `<div class="map-toolbar">` +
      `<span class="map-toolbar-title">${esc(t('htmlCard.title'))}</span>` +
      `<div class="map-toolbar-actions">` +
        `<button type="button" class="html-source-toggle" title="${attr(t('htmlCard.sourceToggle'))}" aria-label="${attr(t('htmlCard.sourceToggle'))}">${esc(t('htmlCard.sourceToggle'))}</button>` +
      `</div>` +
    `</div>` +
    `<div class="map-loading html-loading" role="status" aria-live="polite">` +
      `<span class="diagram-loading-visual" aria-hidden="true"><span class="loading-sun">${'<i></i>'.repeat(12)}</span></span>` +
      `<span class="diagram-loading-label">${esc(t('htmlCard.loading'))}</span>` +
    `</div>` +
    `<div class="html-frame-wrap"></div>` +
    `<div class="html-refs-hint" role="status"></div>` +
    `<div class="html-error" role="alert"></div>` +
    `<pre class="html-source"><code class="hljs language-html">${esc(source)}</code></pre>` +
    `</div>`;
}

function htmlRawOf(slot: HTMLElement): string {
  return slot.querySelector<HTMLElement>('.html-source code')?.textContent
    ?? slot.getAttribute('data-html-raw')
    ?? '';
}

function setHtmlState(slot: HTMLElement, state: 'loading' | 'ready' | 'error', message?: string): void {
  slot.setAttribute('data-html-state', state);
  const errorBox = slot.querySelector<HTMLElement>('.html-error');
  if (!errorBox) return;
  errorBox.textContent = state === 'error' ? (message ?? '') : '';
}

/** One ```html slot: persist the source (save_artifact 'card' →
 * ~/.pure/cache/card/) and load it back through asset:// in a sandboxed
 * iframe. 480px tall with internal scrolling — the card is the frame; a
 * taller/interactive layout is the model's job inside the frame. Persist
 * failure (no Tauri, disk error) degrades to the source view, never silent. */
async function hydrateHtmlCard(slot: HTMLElement): Promise<void> {
  const source = htmlRawOf(slot);
  const wrap = slot.querySelector<HTMLElement>('.html-frame-wrap');
  if (!wrap) return;
  // 资源加载器必须在页面自己的脚本之前跑：卡里的瓦片/模型请求由它转给宿主
  // 缓存，取不到时走透明占位而不是把整页卡在 pending 上。卡片源码展示仍用
  // 原文，落盘的是注入后的版本。
  const token = issuePreviewCardToken();
  const prepared = injectPreviewAssetLoader(source, token);
  let dataBase64 = '';
  try {
    dataBase64 = btoa(unescape(encodeURIComponent(prepared)));
  } catch {
    setHtmlState(slot, 'error', t('htmlCard.failed'));
    return;
  }
  try {
    const core = await loadTauriCore();
    if (!core) throw new Error('Tauri core unavailable');
    const basename = `card-${Math.abs(hashString(source)).toString(36)}.html`;
    const path = await core.invoke('save_artifact', { kind: 'card', basename, dataBase64 });
    const frame = document.createElement('iframe');
    frame.className = 'html-frame';
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.setAttribute('title', t('htmlCard.title'));
    // Same local-path → asset:// conversion the GeneratedImage <img> uses.
    frame.src = assetUrlFor(String(path));
    wrap.innerHTML = '';
    wrap.appendChild(frame);
    setHtmlState(slot, 'ready');
    // 外部引用提示（2026-11-17 真机判例）：多文件原型把 CSS/JS 当独立代码块
    // 贴在对话里、从不写盘——卡片 iframe 只含自身 HTML，<link>/<script> 指向
    // 的本地文件不存在，渲染成无样式裸页（用户复诉「像没加载 CSS」）。检测到
    // 相对路径引用即亮提示行，指路完整形态（write_file 落盘 + 浏览器打开）。
    const refsHint = slot.querySelector<HTMLElement>('.html-refs-hint');
    if (refsHint) {
      refsHint.textContent = /(?:href|src)\s*=\s*["'](?!(?:https?:|data:|#|\/\/|asset:))[^"']+\.(?:css|m?js|png|jpe?g|svg|gif|webp|woff2?)["']/i.test(source)
        ? t('htmlCard.externalRefs')
        : '';
    }
    // 静默空白兜底（2026-11-09）：ready 置位不依赖 frame 真加载——asset 协议
    // 作用域/路径转换在哪一环断掉，界面上都只剩一张 0 内容的 iframe。10s 无
    // load 即转 error 态（呈现层藏掉空卡体、亮出错误行，源码仍可切），不再
    // 无限转圈、不再无声空白。
    let loaded = false;
    frame.addEventListener('load', () => { loaded = true; });
    window.setTimeout(() => {
      if (!loaded && slot.getAttribute('data-html-state') === 'ready') {
        setHtmlState(slot, 'error', `${t('htmlCard.failed')}：asset 加载超时（协议或路径被拦）`);
      }
    }, 10_000);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    setHtmlState(slot, 'error', `${t('htmlCard.failed')}：${detail}`);
  }
}

/** FNV-1a over UTF-8 bytes — basename stability for identical card sources
 * (same source + re-render does not pile up files with fresh timestamps). */
function hashString(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

async function renderHtmlCards(container: HTMLElement): Promise<void> {
  const slots = Array.from(container.querySelectorAll<HTMLElement>('.html-slot:not([data-processed])'));
  if (slots.length === 0) return;
  for (const slot of slots) {
    slot.setAttribute('data-processed', 'true');
    void hydrateHtmlCard(slot);
  }
}

function bindHtmlControls(container: HTMLElement): void {
  for (const slot of Array.from(container.querySelectorAll<HTMLElement>('.html-slot'))) {
    if (slot.hasAttribute('data-html-controls-bound')) continue;
    slot.setAttribute('data-html-controls-bound', 'true');
    const toggle = slot.querySelector<HTMLButtonElement>('.html-source-toggle');
    toggle?.addEventListener('click', () => {
      slot.classList.toggle('show-source');
      toggle.textContent = slot.classList.contains('show-source')
        ? t('htmlCard.sourceHide')
        : t('htmlCard.sourceToggle');
    });
  }
}

/** Carry hydrated html slots across the innerHTML swap (same rationale as
 * preserveLiveMapSlots: rebuilding would visibly flash painted → loading). */
function preserveLiveHtmlSlots(container: HTMLElement): PreservedSlot[] {
  const preserved: PreservedSlot[] = [];
  for (const el of Array.from(container.querySelectorAll<HTMLElement>('.html-slot'))) {
    preserved.push({ raw: htmlRawOf(el), el });
  }
  return preserved;
}

function adoptPreservedHtmlSlots(container: HTMLElement, preserved: PreservedSlot[]): void {
  for (const { raw, el } of preserved) {
    const incoming = Array.from(container.querySelectorAll<HTMLElement>('.html-slot'))
      .find((slot) => !slot.hasAttribute('data-processed') && htmlRawOf(slot) === raw);
    if (!incoming) continue;
    incoming.replaceWith(el);
  }
}

/** A hydrated (or errored/in-flight) live slot that must survive an innerHTML
 *  swap. Shared by maps and the four diagram kinds. */
interface PreservedSlot {
  raw: string;
  el: HTMLElement;
}

/** Harvest map slots from the outgoing DOM so the completion render can
 * re-attach them instead of rebuilding (and re-fetching tiles for) maps the
 * user is already looking at. STILL-LOADING slots are preserved too: with the
 * silent-retry strategy a slot can legitimately sit in loading for a while
 * (slow/blocked tile sources), and dropping it here made every streaming
 * re-render tear the render down and restart it — the loading↔blank flicker.
 * The adopted node keeps its hydration, tile cache, listeners and in-flight
 * render; renderMapNodes skips it via its data-processed marker. */
function preserveLiveMapSlots(container: HTMLElement): PreservedSlot[] {
  const preserved: PreservedSlot[] = [];
  for (const el of Array.from(container.querySelectorAll<HTMLElement>('.map-slot'))) {
    preserved.push({ raw: mapRawOf(el), el });
  }
  return preserved;
}

/** Re-attach preserved map slots into the freshly parsed DOM, matching by
 * identical map payload (first-come-first-served for duplicates). The adopted
 * node keeps its hydration, tile cache, listeners and source-toggle state;
 * renderMapNodes skips it via its data-processed marker. */
function adoptPreservedMapSlots(container: HTMLElement, preserved: PreservedSlot[]): void {
  if (preserved.length === 0) return;
  const queue = new Map<string, HTMLElement[]>();
  for (const p of preserved) {
    const list = queue.get(p.raw);
    if (list) list.push(p.el);
    else queue.set(p.raw, [p.el]);
  }
  for (const slot of Array.from(container.querySelectorAll<HTMLElement>('.map-slot'))) {
    const candidates = queue.get(mapRawOf(slot));
    const candidate = candidates?.shift();
    if (!candidate) continue;
    slot.replaceWith(candidate);
  }
}

/** Same contract as the map adoption above, for the four diagram kinds. With
 *  streaming hydration a diagram's SVG can paint while the answer is still
 *  streaming; the completion render re-parses the same text, and a plain
 *  innerHTML swap flashed every such diagram painted → loading → painted.
 *  Finished AND still-loading slots are preserved: the adopted node keeps its
 *  hydration, in-flight render, listeners and source-toggle state, and the
 *  hydration passes below skip it via data-processed. */
function preserveLiveDiagramSlots(container: HTMLElement): PreservedSlot[] {
  const preserved: PreservedSlot[] = [];
  for (const el of Array.from(container.querySelectorAll<HTMLElement>('.diagram-slot'))) {
    preserved.push({ raw: diagramRawOf(el), el });
  }
  return preserved;
}

function adoptPreservedDiagramSlots(container: HTMLElement, preserved: PreservedSlot[]): void {
  if (preserved.length === 0) return;
  const queue = new Map<string, HTMLElement[]>();
  for (const p of preserved) {
    const list = queue.get(p.raw);
    if (list) list.push(p.el);
    else queue.set(p.raw, [p.el]);
  }
  // Multi-SVG fences adopt through their gallery wrapper: re-attach the whole
  // gallery when every payload matches, otherwise leave it to a fresh render.
  for (const gallery of Array.from(container.querySelectorAll<HTMLElement>('.svg-gallery'))) {
    const slots = Array.from(gallery.children).filter((child): child is HTMLElement => child.classList.contains('diagram-slot'));
    if (slots.length === 0) continue;
    const matched = slots.map((slot) => queue.get(diagramRawOf(slot))?.shift() ?? null);
    if (matched.some((m) => m === null)) continue;
    gallery.replaceChildren(...(matched as HTMLElement[]));
  }
  for (const slot of Array.from(container.querySelectorAll<HTMLElement>('.diagram-slot'))) {
    const candidate = queue.get(diagramRawOf(slot))?.shift();
    if (!candidate) continue;
    slot.replaceWith(candidate);
  }
}

/** Same adoption contract for plain markdown images (`md-img-wrap`): the
 *  completion render re-parses the same text the user watched stream, and a
 *  plain innerHTML swap forced every already-painted picture to re-request and
 *  re-decode — data: URLs (paste thumbs, small inline images) have no HTTP
 *  cache, so the flash was a full repaint. Wrappers with a non-empty img src
 *  are matched by src and moved back wholesale, keeping the decoded bitmap and
 *  the double-click viewer binding; unmatched ones render fresh as usual. */
/** Both plain images and Lottie wraps participate in live adoption: a Lottie
 *  wrap carries a mounted SVG player, and re-creating it on completion would
 *  restart the animation from frame 0 (visible flicker). */
function liveImageWrapKey(el: HTMLElement): string {
  const raw = el.querySelector('img')?.getAttribute('src') ?? '';
  if (raw) return raw;
  const lottieSrc = el.getAttribute('data-lottie-src')
    ?? el.querySelector('.md-lottie')?.getAttribute('data-lottie-src')
    ?? '';
  return lottieSrc ? `lottie:${lottieSrc}` : '';
}

function preserveLiveImageWraps(container: HTMLElement): PreservedSlot[] {
  const preserved: PreservedSlot[] = [];
  for (const el of Array.from(container.querySelectorAll<HTMLElement>('.md-img-wrap'))) {
    const src = liveImageWrapKey(el);
    if (!src) continue;
    preserved.push({ raw: src, el });
  }
  return preserved;
}

function adoptPreservedImageWraps(container: HTMLElement, preserved: PreservedSlot[]): void {
  if (preserved.length === 0) return;
  const queue = new Map<string, HTMLElement[]>();
  for (const p of preserved) {
    const list = queue.get(p.raw);
    if (list) list.push(p.el);
    else queue.set(p.raw, [p.el]);
  }
  for (const wrap of Array.from(container.querySelectorAll<HTMLElement>('.md-img-wrap'))) {
    const src = liveImageWrapKey(wrap);
    const candidate = queue.get(src)?.shift();
    if (!candidate) continue;
    wrap.replaceWith(candidate);
  }
}

function setMapState(slot: HTMLElement, state: 'loading' | 'preview' | 'error', message = ''): void {
  slot.setAttribute('data-map-state', state);
  slot.setAttribute('aria-busy', String(state === 'loading'));
  if (state === 'error') recordFormValidation('map', 'failed', message);
  const error = slot.querySelector<HTMLElement>('.map-error');
  if (error) {
    // 地图的错误态只有两个来源——payload parse 失败与结构缺 canvas——都是
    // 确定性失败：重试重 parse 的永远是同一段坏 raw。错误卡只留「查看数据」，
    // 不给一个点了必然原地复发的重试按钮（真机判例：重试被连环点击无成效）。
    error.innerHTML = state === 'error'
      ? `<strong>${esc(t('diagram.renderFailed'))}</strong><span>${esc(message)}</span>`
      : '';
  }
  if (state !== 'preview') {
    slot.querySelector('.diagram-repaired')?.remove();
    repairedSources.delete(slot);
  }
}

type LeafletMapModule = typeof import('./leafletMap');
let leafletMapMod: LeafletMapModule | null = null;

async function ensureLeafletMap(): Promise<LeafletMapModule> {
  if (!leafletMapMod) {
    try {
      leafletMapMod = await withTimeout(import('./leafletMap'));
    } catch {
      // Same one-shot re-import rationale as ensureEchartsChart: a failed
      // module evaluation is not cached, so the retry re-runs it.
      leafletMapMod = await withTimeout(import('./leafletMap'));
    }
  }
  return leafletMapMod;
}

async function renderMapNodes(container: HTMLElement): Promise<void> {
  const slots = Array.from(container.querySelectorAll<HTMLElement>('.map-slot:not([data-processed])'));
  if (slots.length === 0) return;
  const attempts = slots.map((slot) => ({ slot, version: nextDiagramRenderVersion(slot) }));

  for (const { slot, version } of attempts) {
    if (!isCurrentDiagramRender(slot, version)) continue;
    slot.setAttribute('data-processed', 'true');
    setMapState(slot, 'loading');
  }
  // Yield two frames so the slot is laid out before leaflet measures it — a
  // 0-width canvas would otherwise render a distorted/blank map.
  await new Promise<void>((resolve) => {
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    } else {
      setTimeout(resolve, 0);
    }
  });

  let mod: LeafletMapModule;
  try {
    mod = await ensureLeafletMap();
  } catch (err) {
    // ensureLeafletMap already re-imported once (failed module evaluations
    // are not cached); a second failure means the chunk is genuinely broken.
    // Full stack to the console — the card only shows the message.
    console.error('[pure] map module load failed:', err);
    const detail = err instanceof Error ? err.message : String(err);
    for (const { slot, version } of attempts) {
      if (!isCurrentDiagramRender(slot, version)) continue;
      setMapState(slot, 'error', `${t('diagram.loadFailed')}（地图模块）：${detail}。请重启应用后重试；如持续出现请检查应用完整性。`);
    }
    return;
  }

  for (const { slot, version } of attempts) {
    await processMapSlot(slot, version, mod);
  }
}

/** One map slot, parse → renderMapInto (tiles settle asynchronously via the
 *  onTileStatus callback) → route warning. The caller decides whether to wait
 *  for the tile-level settle (waitForMapSlotSettled) — the batch pass doesn't
 *  (fire-and-forget, same as before), the document-order dispatcher does. */
async function processMapSlot(slot: HTMLElement, version: number, mod: LeafletMapModule): Promise<void> {
  if (!isCurrentDiagramRender(slot, version)) return;
  const canvas = slot.querySelector<HTMLElement>('.map-canvas');
  if (!canvas) {
    setMapState(slot, 'error', t('diagram.missingTarget'));
    return;
  }
  let parsed: ReturnType<typeof mod.parseMapSource>;
  try {
    parsed = mod.parseMapSource(mapRawOf(slot));
  } catch (err) {
    // A malformed map payload is deterministic — retrying never fixes it —
    // so this is the ONE map failure that stays visible (with the raw
    // source view). No retry button: it would re-parse the same broken
    // raw and land here again. Everything transient is silent.
    if (!isCurrentDiagramRender(slot, version)) return;
    const raw = err instanceof Error ? err.message : String(err);
    setMapState(slot, 'error', raw.includes('map 数据') ? raw : t('diagram.renderFailed'));
    return;
  }
  try {
    mod.renderMapInto(canvas, parsed.spec, {
      onTileStatus: (status, detail) => {
        if (!isCurrentDiagramRender(slot, version)) return;
        if (status === 'error') {
          // 真话第一跳就回流（2026-11-05 判例）：静默重试按设计保持 loading，
          // 但失败原因不能等 8 次退避耗尽才见——事件器聚合归并重复计数，
          // 下一轮 user-turn 的 envFacts 就能看到瓦片链死在哪一步。
          recordFormValidation('map', 'failed', detail ?? 'tiles unsettled');
          slot.dataset.mapErrorDetail = detail ?? '';
          // 底图失败对用户不可见：卡片保持 loading（转圈圈），后台按退避
          // 静默重试，直到瓦片真正渲染出来才撤销 loading、显示地图。
          scheduleSilentMapRetry(slot, version);
        } else if (status === 'ready') {
          // 瓦片确认可见——这是唯一撤掉 loading 的时刻。
          cancelSilentMapRetry(slot);
          mapRetryAttempts.delete(slot);
          delete slot.dataset.mapErrorDetail;
          setMapState(slot, 'preview');
        }
      },
    });
    if (!isCurrentDiagramRender(slot, version)) return;
    if (parsed.repaired && parsed.repairedSource) markDiagramRepaired(slot, parsed.repairedSource);
    // Programmatic route-direction warning: surfaced as a visible banner
    // on the map when waypoints head away from the destination.
    if (parsed.spec.routeWarningText) {
      const warnEl = slot.querySelector<HTMLElement>('.map-route-warning');
      if (warnEl) {
        warnEl.textContent = '';
        const icon = document.createElement('span');
        icon.className = 'map-route-warning-icon';
        icon.textContent = '⚠️';
        warnEl.appendChild(icon);
        const msg = document.createElement('span');
        msg.className = 'map-route-warning-text';
        msg.textContent = parsed.spec.routeWarningText;
        warnEl.appendChild(msg);
      }
    }
  } catch (err) {
    // Render-time failure (DOM/timing/tile layer) is transient by nature —
    // keep the spinner up and retry in the background instead of flashing
    // an error card. But it must not be silent to the console and the
    // validation feed: a throw here kills markers AND tiles together
    // (2026-11-05 field regression — the empty catch left the spinner as
    // the only symptom and nothing observable anywhere else).
    const detail = err instanceof Error ? err.message : String(err);
    console.error('[pure] map render failed:', detail);
    if (isCurrentDiagramRender(slot, version)) {
      slot.dataset.mapErrorDetail = detail;
      recordFormValidation('map', 'failed', `render: ${detail}`);
      scheduleSilentMapRetry(slot, version);
    }
  }
}

function retryMapSlot(slot: HTMLElement): void {
  const canvas = slot.querySelector<HTMLElement>('.map-canvas');
  if (!canvas) return;
  leafletMapMod?.clearMapTileMemoryCache();
  cancelSilentMapRetry(slot);
  mapRetryAttempts.delete(slot); // a manual refresh restarts the retry budget
  slot.removeAttribute('data-processed');
  setMapState(slot, 'loading');
  const host = slot.parentElement ?? slot;
  void renderMapNodes(host);
}

// ── Silent map retry ──
// Tile failures are never shown to the user and NEVER rebuild the map. The
// slot stays in its loading state — where the canvas is fully invisible — and
// the retry loop re-requests ONLY the tile layer of the existing map instance
// (reloadMapTiles: no dispose, no overlay repaint, nothing to see). A 'ready'
// from a genuinely drawn tile is the one event that lifts the spinner.
// Attempts are capped: past the cap the spinner simply stays up and the
// manual refresh button remains the user's explicit way to try again.

const mapRetryTimers = new WeakMap<HTMLElement, ReturnType<typeof setTimeout>>();
const mapRetryAttempts = new WeakMap<HTMLElement, number>();
const MAX_SILENT_MAP_RETRIES = 8;

function cancelSilentMapRetry(slot: HTMLElement): void {
  const pending = mapRetryTimers.get(slot);
  if (pending !== undefined) clearTimeout(pending);
  mapRetryTimers.delete(slot);
}

function scheduleSilentMapRetry(slot: HTMLElement, version: number): void {
  if (mapRetryTimers.has(slot)) return;
  const attempts = (mapRetryAttempts.get(slot) ?? 0) + 1;
  mapRetryAttempts.set(slot, attempts);
  if (attempts > MAX_SILENT_MAP_RETRIES) {
    // 耗尽必须落终态：此前直接 return，loading 遮罩永远不撤——spinner
    // 无限转，用户不知道图死在哪一步；hold gate 也永远等不到 settle
    // （2026-11-03 时序定调的配套：hold 到 settle 的前提是 settle 必达）。
    // 刀 6 同步受益：错误终态会被记成校验事件回流给模型（瓦片受限是环境
    // 问题，模型看到可自行决定换静态形式，不用改 map 源码）。
    // 文案带瓦片链的最后失败详情（同日判例：通用「瓦片全部失败」让真凶
    // 不可观测，诊断只能靠猜）。
    const detail = slot.dataset.mapErrorDetail;
    setMapState(slot, 'error', detail
      ? `${t('diagram.tilesFailed')}（${detail}）`
      : t('diagram.tilesFailed'));
    return;
  }
  // 5s → 10s → 20s → capped 30s. Each round reloads only the tile layer of
  // the live map, so even a failed attempt cannot flash anything on screen.
  const delay = Math.min(5_000 * 2 ** (attempts - 1), 30_000);
  const timer = setTimeout(() => {
    mapRetryTimers.delete(slot);
    if (!slot.isConnected) return;
    if (!isCurrentDiagramRender(slot, version)) return;
    const canvas = slot.querySelector<HTMLElement>('.map-canvas');
    if (!canvas) return;
    leafletMapMod?.reloadMapTiles(canvas);
    // Chain to the next attempt unconditionally: a reload whose tiles fail
    // again fires no status event (the one-shot 12s timer was consumed by the
    // initial render), so the loop must drive itself. Only 'ready' — a tile
    // that truly drew — cancels the chain and lifts the spinner.
    scheduleSilentMapRetry(slot, version);
  }, delay);
  mapRetryTimers.set(slot, timer);
}

// ── Block-level serial timing (document-order dispatcher) ──
// 2026-11-03 定调（用户）：对话流时序不变量——文档序相邻块 a→b，b 进入可见
// DOM 前 a 必须已落「渲染终态」（preview/error 或图片 load/error），形式
// 无关。completion 面按形式分批（svg 全部→chart 全部→…→mermaid 全部）是
// 形式间乱序：文档序 [mermaid, map] 会先出 map 后出 mermaid。此 dispatcher
// 把六种 fence slot + markdown 图片按 DOM 序逐个渲染，一个落终态才轮下一个。
// 文字段不扣：同步渲染无空窗，「未完成态」不存在。流式面的同一不变量由
// streamingMapGate / streamingDiagramGate / streamingImageGate 保证。

const MAP_SETTLE_POLL_MS = 60;

/** 双 rAF 让 loading 占位先布局——leaflet/echarts 量 0 宽容器会渲出变形图。 */
async function yieldTwoFrames(): Promise<void> {
  await new Promise<void>((resolve) => {
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    } else {
      setTimeout(resolve, 0);
    }
  });
}

/** map slot 的瓦片级 settle 等待：renderMapInto 同步返回但瓦片异步 ready，
 *  静默重试期间 data-map-state 停在 loading；preview（瓦片可见）与 error
 *  （含重试耗尽的 tilesFailed）是仅有的两个终态。预算是挂死保险丝，不是
 *  限速——正常渲染秒级落定，永远等不到超时。 */
export async function waitForMapSlotSettled(slot: HTMLElement, budgetMs: number): Promise<void> {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    const state = slot.getAttribute('data-map-state');
    if (state === 'preview' || state === 'error') return;
    await new Promise((resolve) => setTimeout(resolve, MAP_SETTLE_POLL_MS));
  }
}

/** markdown 图片（.md-img-wrap）的加载 settle。视口外的 lazy 图跳过——
 *  loading="lazy" 让它们在滚动到位前不 fetch，「未加载」不是「未完成」。 */
export async function waitForImagesSettled(wrap: HTMLElement, budgetMs: number): Promise<void> {
  const imgs = Array.from(wrap.querySelectorAll<HTMLImageElement>('img.md-img'));
  const deadline = Date.now() + budgetMs;
  for (const img of imgs) {
    if (img.complete) continue;
    const rect = img.getBoundingClientRect();
    if (rect.bottom < 0 || rect.top > window.innerHeight) continue;
    const remaining = Math.max(0, deadline - Date.now());
    await new Promise<void>((resolve) => {
      const done = () => {
        img.removeEventListener('load', done);
        img.removeEventListener('error', done);
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(done, remaining);
      img.addEventListener('load', done);
      img.addEventListener('error', done);
    });
  }
}

/** 文档序 dispatcher 的单 slot 路径：模块懒加载 → claim（含各形式的批首
 *  特有动作）→ 双 rAF → process 体。map 的瓦片级 settle 等待由 dispatcher
 *  循环按「是否还有下一个异步块」决定（等待扣的是下一个块的放行，不扣
 *  renderMarkdown 尾部的绑定/chips——它们不是可视块）。 */
async function renderOneSlotInOrder(slot: HTMLElement): Promise<void> {
  if (slot.classList.contains('mermaid-slot')) {
    let mermaid: MermaidAPI;
    try {
      mermaid = await withTimeout(ensureMermaid());
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      slot.setAttribute('data-processed', 'true');
      setDiagramState(slot, 'error', `${t('diagram.loadFailed')}（流程图模块）：${detail}`);
      return;
    }
    await yieldTwoFrames();
    await processMermaidSlot(slot, nextDiagramRenderVersion(slot), mermaid);
    return;
  }
  if (slot.classList.contains('puml-slot')) {
    let mod: typeof import('./plantumlDiagram');
    try {
      mod = await ensurePlantuml();
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      slot.setAttribute('data-processed', 'true');
      setDiagramState(slot, 'error', `${t('diagram.loadFailed')}（PlantUML 模块）：${detail}`);
      return;
    }
    slot.setAttribute('data-processed', 'true');
    setDiagramState(slot, 'loading');
    await yieldTwoFrames();
    await processPumlSlot(slot, nextDiagramRenderVersion(slot), mod, isDark());
    return;
  }
  if (slot.classList.contains('svg-slot')) {
    // svg 的 claim 带批首特有动作：preview 视图 + 清 target（防大源码闪烁）。
    slot.setAttribute('data-processed', 'true');
    slot.setAttribute('data-view', 'preview');
    const target = slot.querySelector<HTMLElement>('.svg-target');
    if (target) target.innerHTML = '';
    setDiagramState(slot, 'loading');
    await yieldTwoFrames();
    await processSvgSlot(slot, nextDiagramRenderVersion(slot));
    return;
  }
  if (slot.classList.contains('chart-slot')) {
    let mod: typeof import('./echartsChart');
    try {
      mod = await ensureEchartsChart();
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      slot.setAttribute('data-processed', 'true');
      setDiagramState(slot, 'error', `${t('diagram.loadFailed')}（图表模块）：${detail}`);
      return;
    }
    slot.setAttribute('data-processed', 'true');
    setDiagramState(slot, 'loading');
    await yieldTwoFrames();
    await processChartSlot(slot, nextDiagramRenderVersion(slot), mod);
    return;
  }
  if (slot.classList.contains('paint-slot')) {
    slot.setAttribute('data-processed', 'true');
    setDiagramState(slot, 'loading');
    // Pre-shape the loading card to the finished aspect ratio (same as the
    // batch header) so the reveal doesn't jump geometry.
    try {
      const { spec } = parsePaintSource(diagramRawOf(slot));
      slot.style.setProperty('--paint-aspect', `${spec.width} / ${spec.height}`);
    } catch { /* parse fails → error card later */ }
    await yieldTwoFrames();
    await processPaintSlot(slot, nextDiagramRenderVersion(slot));
    return;
  }
  if (slot.classList.contains('map-slot')) {
    let mod: LeafletMapModule;
    try {
      mod = await ensureLeafletMap();
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      slot.setAttribute('data-processed', 'true');
      setMapState(slot, 'error', `${t('diagram.loadFailed')}（地图模块）：${detail}。请重启应用后重试；如持续出现请检查应用完整性。`);
      return;
    }
    slot.setAttribute('data-processed', 'true');
    setMapState(slot, 'loading');
    await yieldTwoFrames();
    await processMapSlot(slot, nextDiagramRenderVersion(slot), mod);
    return;
  }
  if (slot.classList.contains('html-slot')) {
    slot.setAttribute('data-processed', 'true');
    await hydrateHtmlCard(slot);
  }
}

/** Completion 面的可视块渲染编排。serial（活渲染）=六种 fence slot +
 *  markdown 图片按 DOM 序逐个渲完（含 map 瓦片 settle / 图片 load settle）
 *  才轮下一个——选择器并集的 querySelectorAll 天然文档序；preserve 采纳
 *  （data-processed / data-timing-pass 在身）与未闭合 fence 的 slot 自然
 *  跳过。parallel（冷恢复/回放，默认）=旧批处理序，无等待。 */
async function renderAsyncBlocksInDocumentOrder(container: HTMLElement, timing: 'serial' | 'parallel'): Promise<void> {
  if (timing === 'parallel') {
    await renderSvgNodes(container);
    await renderChartNodes(container);
    await renderPaintNodes(container);
    await renderMapNodes(container);
    await renderPumlNodes(container);
    await renderMermaidNodes(container);
    await renderHtmlCards(container);
    return;
  }
  const selector = [
    '.mermaid-slot:not([data-processed])',
    '.puml-slot:not([data-processed])',
    '.svg-slot:not([data-processed])',
    '.chart-slot:not([data-processed])',
    '.paint-slot:not([data-processed])',
    '.map-slot:not([data-processed])',
    '.html-slot:not([data-processed])',
    '.md-img-wrap:not([data-timing-pass])',
  ].join(',');
  const units = Array.from(container.querySelectorAll<HTMLElement>(selector))
    .filter((el) => !el.classList.contains('md-img-wrap') && !streamFenceOpen(el));
  for (let i = 0; i < units.length; i++) {
    const unit = units[i];
    if (unit.classList.contains('md-img-wrap')) {
      await waitForImagesSettled(unit, DIAGRAM_HOLD_BUDGET_MS);
      unit.setAttribute('data-timing-pass', '1');
      continue;
    }
    await renderOneSlotInOrder(unit);
    // map 瓦片 settle 只扣下一个异步块的放行；map 是最后一个 unit 时不等
    // （尾部绑定/chips 不是可视块，不被渲染时序扣）。
    if (unit.classList.contains('map-slot') && i < units.length - 1) {
      await waitForMapSlotSettled(unit, DIAGRAM_HOLD_BUDGET_MS);
    }
  }
}

function bindMapControls(container: HTMLElement): void {
  for (const slot of Array.from(container.querySelectorAll<HTMLElement>('.map-slot'))) {
    if (slot.hasAttribute('data-map-controls-bound')) continue;
    slot.setAttribute('data-map-controls-bound', 'true');
    const refresh = slot.querySelector<HTMLButtonElement>('.map-refresh');
    refresh?.addEventListener('click', () => retryMapSlot(slot));
    const toggle = slot.querySelector<HTMLButtonElement>('.map-source-toggle');
    if (toggle) {
      toggle.addEventListener('click', () => {
        slot.classList.toggle('show-source');
        toggle.textContent = slot.classList.contains('show-source')
          ? t('map.sourceHide')
          : t('map.sourceToggle');
      });
    }
    // Expand → fullscreen interactive map. The inline card stays static; the
    // lightbox is the only place the map accepts pan / zoom / tap. Both the
    // toolbar button and the hover hint over the canvas trigger it.
    const openLightbox = (): void => {
      const canvas = slot.querySelector<HTMLElement>('.map-canvas');
      if (!canvas) return;
      // Re-parse the raw source so the lightbox shows the same repaired JSON
      // (and the same route-direction warnings) as the inline preview.
      void ensureLeafletMap().then((mod) => {
        try {
          const { spec } = mod.parseMapSource(mapRawOf(slot));
          mod.openMapLightbox(spec);
        } catch {
          // A broken source would already be showing an inline error; opening
          // the lightbox on top of that would just re-throw, so ignore it.
        }
      });
    };
    for (const btn of slot.querySelectorAll<HTMLButtonElement>('.map-expand, .map-expand-hint')) {
      btn.addEventListener('click', openLightbox);
    }
  }
}

// ── hljs: synchronous per-bubble ──

/** P2-1（2026-11-13 性能审计）：整条消息的同步高亮总预算。单块 30k 闸
 *  （STREAM_HLJS_SKIP_ABOVE）只防单个巨块，一条消息带多个 20-30k 代码块
 *  时叠加仍是一帧长任务——预算封顶后超出部分懒高亮（进入视口才跑，滚到
 *  哪亮到哪），markdown 形态与代码可读性不降级。 */
export const HLJS_BUDGET_CHARS = 100_000;

/**
 * 按预算给出每个代码块的归属（按块序）：'sync'=预算内同步高亮，'lazy'=
 * 超预算懒高亮（进视口才跑），'skip'=超单块闸保持纯文本（永不高亮）。
 * 预算按块序消耗——先到先得。导出供测试锁预算语义，highlightAll 消费。
 */
export type HljsPartition = Array<'sync' | 'lazy' | 'skip'>;

export function partitionHljsBudget(
  lengths: number[],
  budget: number = HLJS_BUDGET_CHARS,
  skipAbove: number = STREAM_HLJS_SKIP_ABOVE,
): HljsPartition {
  const plan: HljsPartition = [];
  let remaining = budget;
  for (const length of lengths) {
    if (length > skipAbove) {
      plan.push('skip');
    } else if (remaining <= 0) {
      plan.push('lazy');
    } else {
      remaining -= length;
      plan.push('sync');
    }
  }
  return plan;
}

function highlightAll(container: HTMLElement): void {
  const els = Array.from(
    container.querySelectorAll<HTMLElement>('pre code.hljs, pre code[class*="language-"]'),
  );
  const plan = partitionHljsBudget(els.map((el) => el.textContent?.length ?? 0));
  const lazy: HTMLElement[] = [];
  els.forEach((el, i) => {
    // Same freeze guard as streaming (plan 'skip'): hljs on a giant single
    // block (a whole HTML file as one fence) can block the main thread for
    // seconds. Keep it as readable plain text instead of freezing the app.
    if (plan[i] !== 'sync') {
      if (plan[i] === 'lazy') lazy.push(el);
      return;
    }
    try {
      hljs.highlightElement(el);
    } catch {
      /* keep raw text on parse failure */
    }
  });
  if (lazy.length === 0) return;
  if (typeof IntersectionObserver !== 'function') return; // 老环境：保持纯文本可读
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const el = entry.target as HTMLElement;
      observer.unobserve(el);
      el.dataset.hljsLazy = undefined;
      try {
        hljs.highlightElement(el);
      } catch {
        /* keep raw text on parse failure */
      }
    }
  }, { rootMargin: '200px' });
  for (const el of lazy) {
    el.dataset.hljsLazy = 'pending';
    observer.observe(el);
  }
}

// ── Public API ──


/**
 * Parse `text` as Markdown and render into `container` with syntax highlighting
 * (hljs), inline mermaid diagrams, and locally rendered PlantUML diagrams.
 */
export async function renderMarkdown(
  text: string,
  container: HTMLElement,
  options: { yieldBeforeParse?: boolean; visualTiming?: 'serial' | 'parallel' } = {},
): Promise<void> {
  await renderMarkdownInner(text, container, options);
}

/** 最后兜底（2026-11-16 bug2 二刀）：完整管线在 parse 级失败时，调用方原本
 *  直接把原文塞回 textContent——用户看到整条消息的 `##`/`**`/``` 全是源码。
 *  先试一次「只 parse + sanitize」的最小渲染（标题、列表、粗体、代码围栏
 *  都能成形，只是没有高亮/图卡/链接）；仍失败才由调用方退回原文。
 *  返回 true = 已经渲染出可用内容。 */
export function renderMarkdownFallback(text: string, container: HTMLElement): boolean {
  try {
    const { text: stripped } = extractSuggestedFollowups(stripAnsi(text));
    const normalized = normalizeCjkBlockMarkers(stripUnterminatedSlotFences(stripped));
    const html = (md.parse(normalizeMapFence(normalized), { async: false }) as string).replace(/\n+$/, '');
    container.innerHTML = DOMPurify.sanitize(html, {
      ADD_ATTR: ['target', 'loading', 'decoding'],
      ADD_URI_SAFE_ATTR: ['src'],
    });
    container.classList.add('md-rendered');
    return true;
  } catch {
    return false;
  }
}

/** 管线阶段隔离（2026-11-16 bug2 二刀）：innerHTML 装好之后的任一后处理
 *  阶段（高亮 / 路径链接 / 图卡 / 控件绑定 / 建议 chips）抛错，都不许把整条
 *  气泡打回 markdown 源码——那正是「大量 ## ** ``` 不渲染」的现场：一个
 *  hljs 或图卡异常经 loader 兜底变成 textContent=原文，用户丢的是整条消息。
 *  失败只留一行带阶段名的日志，其余阶段照常完成；完成态的 HTML 已经是对的。 */
async function renderStage(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    if (typeof console !== 'undefined') {
      const msg = err instanceof Error ? err.message : String(err);
      console.debug(`[markdown] stage ${name} failed (render kept): ${msg}`);
    }
  }
}

async function renderMarkdownInner(
  text: string,
  container: HTMLElement,
  options: { yieldBeforeParse?: boolean; visualTiming?: 'serial' | 'parallel' } = {},
): Promise<void> {
  // Yield before the expensive parse/sanitize/highlight pipeline during live
  // completion. Session replay already slices work into batches, so it opts
  // out here to avoid a second artificial frame gap for every assistant block.
  if (options.yieldBeforeParse !== false) {
    await new Promise<void>((resolve) => {
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => resolve());
      else setTimeout(resolve, 0);
    });
  }
  // 1) Parse to HTML synchronously (renders fenced-code overrides inline).
  // marked always appends a trailing \n; trim it — with white-space:pre-wrap on
  // the bubble, that trailing newline would render as a visible blank line.
  // Strip ANSI escape codes (logs / colored command output echo) so they render
  // as plain text rather than mojibake. Suggested-followups comments come out
  // before parsing — they never render as prose, only as chips at the end.
  const { text: stripped, questions: suggestedQuestions } = extractSuggestedFollowups(stripAnsi(text));
  // C1：公式存在才加载 katex（扩展是同步的，必须先 await 完再进 parse）。
  // katex 加载失败只让公式保持源码，不许连累整条消息（阶段隔离）。
  if (mayContainMath(stripped)) {
    try {
      await ensureKatex();
    } catch (err) {
      if (typeof console !== 'undefined') {
        const msg = err instanceof Error ? err.message : String(err);
        console.debug(`[markdown] katex unavailable (math stays source): ${msg}`);
      }
    }
  }
  // 中断回合可能停在 slot 围栏中途——半截数据不进渲染管线(见函数注释)。
  const settled = stripUnterminatedSlotFences(stripped);
  // 显示层归一化：中文模型常输出 `##标题`/`-项目`/`1.项目` 这类无空格块标记，
  // marked/CommonMark 要求标记后有空格，否则渲染成普通段落、用户看到原始 `##`/`-`。
  // 仅在标记后紧跟 CJK 字符时补空格；代码围栏内文本不动（见 normalizeCjkBlockMarkers）。
  const normalized = normalizeCjkBlockMarkers(settled);
  const html = (md.parse(normalizeMapFence(normalized), { async: false }) as string).replace(/\n+$/, '');
  // Defense-in-depth: the custom renderer already escapes raw HTML and
  // restricts link/image schemes, but sanitize the final HTML anyway so any
  // future renderer gap (or a marked default renderer, e.g. <img>) can never
  // inject executable markup from model output into the WebView. ADD_ATTR keeps
  // our target="_blank" links working; data-* attributes are allowed by default.
  // Hydrated live widgets (Leaflet map slots) are carried across the swap: the
  // completion render re-parses the same text the user watched stream, and a
  // full teardown used to visibly rebuild every already-painted map
  // (painted → loading spinner → painted) — the violent flicker on route
  // answers. Finished slots with an identical payload are adopted back
  // untouched; still-loading ones re-render through the normal hydration.
  const preservedMaps = preserveLiveMapSlots(container);
  const preservedHtml = preserveLiveHtmlSlots(container);
  const preservedDiagrams = preserveLiveDiagramSlots(container);
  const preservedImages = preserveLiveImageWraps(container);
  container.innerHTML = DOMPurify.sanitize(html, {
    // ADD_ATTR: target is ours on links, loading is ours on inline images —
    // neither is in DOMPurify's default allowed set.
    ADD_ATTR: ['target', 'loading', 'decoding'],
    // asset://localhost 的本地图 src(renderer.image 经 convertFileSrc 转出)
    // 不在 DOMPurify 默认 URI 白名单里,不加这个会被整条剥掉、图又死回去。
    // 真正的闸门是 CSP img-src(asset: / asset.localhost / https: 都已放行)。
    ADD_URI_SAFE_ATTR: ['src'],
  });
  adoptPreservedMapSlots(container, preservedMaps);
  adoptPreservedHtmlSlots(container, preservedHtml);
  adoptPreservedDiagramSlots(container, preservedDiagrams);
  adoptPreservedImageWraps(container, preservedImages);
  // Bind image viewers immediately after DOM replacement. Waiting until after
  // Mermaid/chart work below leaves an already-visible image with no dblclick
  // handler while another diagram is still loading.
  await renderStage('bind-images', () => {
    bindMdImagePopup(container);
    // Task-list checkboxes: same early-binding rationale — plain DOM, no engine
    // dependency, and the control is visible as soon as the bubble paints.
    bindTaskCheckboxes(container);
  });
  // Mark the bubble as fully-rendered markdown so CSS can collapse whitespace
  // (white-space:normal). marked emits newline characters BETWEEN block
  // elements (</p>\n<p>, </li>\n<li>, </pre>\n<ul>…); under the bubble's
  // default white-space:pre-wrap each of those renders as a full blank line,
  // inflating the perceived line/paragraph spacing. During streaming (raw
  // text + diffStreaming) pre-wrap stays on; only the finished render flips.
  container.classList.add('md-rendered');

  // 2) Synchronous: hljs over all code blocks (idempotent).
  await renderStage('highlight', () => highlightAll(container));

  // 2b) Clickable file paths: any path-shaped text (prose, inline code, code
  // blocks) becomes a .path-link that opens the path on click. Runs after hljs
  // so highlighted code spans are walked too. During streaming (diffStreaming)
  // paths stay plain text — only the completed render gets links, avoiding
  // re-linking churn on every token.
  await renderStage('linkify', () => linkifyPaths(container));

  // 3) All async visual blocks — the six fence kinds (svg/chart/paint/map/
  // puml/mermaid) plus markdown images. serial（活渲染完成面）=文档序逐块，
  // a 落渲染终态才轮 b（2026-11-03 时序不变量，形式无关）；parallel（默认，
  // 冷会话恢复/回放）=旧批处理序——恢复时用户不在观看生成过程，全块一屏
  // 快速出现，严格序等待是纯开销。Group svg slots first so a multi-svg
  // gallery is laid out as a whole while its slots render one by one.
  await renderStage('diagrams', async () => {
    groupAdjacentSvgSlots(container);
    await renderAsyncBlocksInDocumentOrder(container, options.visualTiming ?? 'parallel');
  });

  // 4b) 每气泡累计代码预算（2026-11-17 判例刀）：完成态把超出预算的代码块
  // 收进折叠壳（流式期不收，见 BUBBLE_CODE_FOLD_LINES 注释）。放在 diagrams
  // 之后——slot 源码视图已定型，排除规则命中稳定；放在 code-actions 之前——
  // 被收壳的块同样拿到复制/保存按钮。
  await renderStage('fold-sweep', () => foldCodeSweep(container));

  // 5) Bind the post-render preview/source controls and diagram viewers.
  await renderStage('bind-controls', () => {
    bindDiagramControls(container);
    bindMapControls(container);
    bindHtmlControls(container);
    bindMermaidPopup(container);
    bindVectorPopup(container);
    bindPaintPopup(container);
    bindMdImagePopup(container);
    mountLottieNodes(container);
  });

  // 6) Add copy + save buttons to code blocks.
  await renderStage('code-actions', () => addCodeBlockActions(container));

  // 7) Suggested follow-ups: the chips land after every rendered block so a
  // reply always ends with them, like a colleague's "接下来可以…" aside.
  await renderStage('followups', () => appendFollowupChips(container, suggestedQuestions));
}

// ═══════════════════════════════════════════════════════════════════════
// Streaming-time renderer
// ═══════════════════════════════════════════════════════════════════════
// The streaming renderer is kept as close to the final one as possible so the
// message the user watches grow is the message they end up with — no layout
// "reset" at completion. Every block (including the still-growing last one) is
// rendered through the normal marked pipeline; mermaid / puml / chart / svg
// blocks emit the same slot the completed render uses. While a diagram fence is
// still OPEN the slot stays a plain loading card; the moment the fence closes,
// streamingDiagramGate starts the render AND holds every later block until the
// picture has painted — the text below a diagram only appears after the
// diagram itself is on screen, and the diagram no longer waits for the whole
// answer to finish (2026-09-23 user report + requirement). The PlantUML engine
// chunk (~6MB) is still pulled lazily by that hydration, not at module load.

const STREAM_THROTTLE_MS = 100;
const STREAM_LONG_TEXT_MS = 160;
const STREAM_VERY_LONG_TEXT_MS = 220;
// 打字退避（2026-11-08 用户报告：流式输出期间打字一卡一顿）。流式渲染的
// 每 tick 全文 lexer + 增量 diff + 重排与打字共享主线程；composer 正在
// 收键时把重渲染窗口拉宽到 300ms（latestText 照收，合并渲染零丢失，停手
// 一个窗口内追平）。不打字时零影响。
const STREAM_TYPING_BACKOFF_MS = 300;
const TYPING_BACKOFF_WINDOW_MS = 900;

let composerTypingUntil = 0;
/** Composer input 事件注入口（main.ts 两个输入框的 input handler 调用）。 */
export function markComposerTyping(): void {
  composerTypingUntil = Date.now() + TYPING_BACKOFF_WINDOW_MS;
}

function typingBackoffActive(): boolean {
  return Date.now() < composerTypingUntil;
}
// Streaming renders re-highlight a still-growing code block every tick; past
// this size hljs becomes the dominant cost and saturates the main thread
// ("app froze / unresponsive"). Above it we skip streaming hljs — the final
// renderMarkdown pass highlights the completed block exactly once.
const STREAM_HLJS_SKIP_ABOVE = 30_000;

/** Diagram hold-gate budget: after this long a still-rendering slot stops
 *  holding up the text below it (the render itself continues in place). */
// 「图先于文」的硬保证（2026-11-03 用户定调：先看到图再看文字才是正常时
// 序）+ 异常保险丝二合一：hold gate 把图后面的文字扣到渲染 settle
// （preview/error）为止；这个预算只防「渲染链自身挂死」的极端情况，不是
// 对慢渲染的常态放行。15s 的量级=初始渲染窗口（引擎/模块懒加载冷启动 +
// 地图瓦片首试的 12s 一次性 timer），正常渲染秒级 settle，永远等不到它。
// 旧值 2.5s 是「兜底放行」语义（2026-09-23 防图卡死文），真机证明它把
// 常态慢渲染全漏给了文字——说明文字抢跑在图前面。
const DIAGRAM_HOLD_BUDGET_MS = 15_000;

/** Let one frame paint between sequential diagram renders: echarts
 *  init+setOption and mermaid layout are synchronous main-thread work, and
 *  back-to-back slots in one message used to freeze the UI for the whole sum
 *  instead of one frame per picture. */
function yieldFrame(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => resolve());
    else setTimeout(resolve, 0);
  });
}

// [活锁刀 D · 2026-11-13 mac 压测现场] 单拍渲染实测 500ms 时旧逻辑
// min(STREAM_VERY_LONG_TEXT_MS, …) 把自适应封死在 220ms——下一拍仍 220ms 就跑，
// 占空比 >70%，主线程无喘息，点击/输入/拖窗全饿死（timer 活锁：webview
// sample 358/2033 样本在 DOMTimer→JSC，二次采样间歇复现）。治法与「打字
// 优先退避」同思路：上一拍实测成本直接抬高下一拍节流窗口（renderCostMs 是
// 实测值不是估计值），cap 1s 防极端摆尾。占空比机械压住 = 交互必有余粮。
// 旧的小成本升级语义保留：renderCostMs ≥18 时至少升到 LONG 档。
const STREAM_ADAPTIVE_THROTTLE_CAP_MS = 1000;

export function streamRenderThrottleMs(textLength: number, renderCostMs = 0): number {
  const sizeDelay = textLength >= 80_000
    ? STREAM_VERY_LONG_TEXT_MS
    : textLength >= 24_000
      ? STREAM_LONG_TEXT_MS
      : STREAM_THROTTLE_MS;
  const legacy = Math.max(sizeDelay, renderCostMs >= 18 ? STREAM_LONG_TEXT_MS : sizeDelay);
  const base = Math.max(legacy, Math.min(renderCostMs, STREAM_ADAPTIVE_THROTTLE_CAP_MS));
  return typingBackoffActive() ? Math.max(base, STREAM_TYPING_BACKOFF_MS) : base;
}

const streamRenderer = new Renderer();
streamRenderer.html = (token: { text: string; block?: boolean }): string => {
  const text = esc(token.text);
  return token.block ? `<p class="md-raw-html">${text}</p>` : text;
};
streamRenderer.link = function (
  this: { parser?: { parseInline(t: unknown[]): string } },
  token: { href: string; title?: string | null; text: string; tokens?: unknown[] },
): string {
  const href = token.href.trim();
  const label = token.tokens?.length && this.parser
    ? this.parser.parseInline(token.tokens)
    : esc(token.text);
  if (/^(https?:|mailto:|#)/i.test(href)) {
    const title = token.title ? ` title="${attr(token.title)}"` : '';
    return `<a href="${attr(href)}"${title} target="_blank" rel="noopener noreferrer">${label}</a>`;
  }
  return label;
};
streamRenderer.code = (token: { text: string; lang?: string }): string => {
  const lang = langOf(token.lang);
  // Same slot as the completed render: a closed ```map fence mounts as a map
  // slot mid-stream (not a plain code block), so the streaming gate can start
  // hydrating it and hold later blocks until the tiles have painted.
  const route = routeOf(lang);
  if (route && route.stream) return route.build(token.text);
  return `<pre><code class="hljs language-${attr(lang)}">${esc(token.text)}</code></pre>`;
};
// 流式期间与完成渲染同一套 image 处理(含本机绝对路径 → asset protocol):
// 没有它 marked 默认 renderer 直出 <img src="/Users/…">,流式破图、完成后
// 才跳成真图,同一条消息闪一次。
streamRenderer.image = (token: { href: string; title?: string | null; text: string }): string => {
  const src = (token.href ?? '').trim();
  const alt = esc(token.text ?? '');
  if (/^[a-z][a-z0-9+.-]*:/i.test(src) && !/^(https?:|data:|blob:)/i.test(src)) return alt;
  const title = token.title ? ` title="${attr(token.title)}"` : '';
  if (richPresentationEnabled() && isLottieSource(src)) return lottieImageHtml(src, alt);
  if (!richPresentationEnabled() && isRichMediaImageSource(src)) return fileLinkImageHtml(src, alt, title);
  return `<span class="md-img-wrap" data-viewer="img"><img class="md-img" src="${attr(assetUrlFor(src))}" alt="${alt}"${title} loading="lazy" decoding="async" /></span>`;
};
const mdStream = new Marked({ gfm: true, breaks: true, renderer: streamRenderer });
mdStream.use({ extensions: [highlightExt] });

interface StreamState {
  timer: number | undefined;
  lastRenderedText: string;
  lastRenderTime: number;
  renderCostMs: number;
  /** Newest text seen; the timer closure reads this so a coalesced render always commits the latest frame, never the stale one from schedule time. */
  latestText: string;
}

const streamStates = new WeakMap<HTMLElement, StreamState>();

function streamStateFor(container: HTMLElement): StreamState {
  let s = streamStates.get(container);
  if (!s) {
    s = { timer: undefined, lastRenderedText: '', lastRenderTime: 0, renderCostMs: 0, latestText: '' };
    streamStates.set(container, s);
  }
  return s;
}

/**
 * Per-block incremental diff. Walks `mdStream.lexer(text)` (top-level tokens)
 * and pair-wise matches each token against the existing DOM child at the same
 * index via `data-md-raw`. Identical raw → leave the child alone (hljs spans,
 * scroll position, and any animation effects are preserved). Different raw →
 * replace with a freshly-rendered-and-highlighted single block. Beyond tokens
 * length → trim trailing old children.
 *
 * Net effect: a long-running stream that adds tokens to ONE block (e.g. writes
 * inner content of a code fence that has already opened) re-renders only that
 * one element, never disturbing adjacent closed fences, paragraphs, or hljs-tagged
 * code blocks.
 */
function ungroupStreamingSvgGalleries(container: HTMLElement): void {
  for (const gallery of Array.from(container.children)) {
    if (!gallery.classList.contains('svg-gallery') || gallery.hasAttribute('data-md-raw')) continue;
    while (gallery.firstElementChild) container.insertBefore(gallery.firstElementChild, gallery);
    gallery.remove();
  }
}

/**
 * True when a ```map fence's raw has its closing line — i.e. the model has
 * finished streaming this block and the payload will not grow any further.
 */
function mapFenceClosed(raw: string): boolean {
  return /```\s*$/.test(raw.trimEnd());
}

/** Fence langs whose streamed blocks mount a live slot (diagram slots for the
 *  four image kinds, the map slot for ```map / ```leaflet). These get the
 *  append-only stability rule below while their fence is still open. */
function slotFenceLang(lang: string): boolean {
  // 口径=routeOf（静态表+运行时自定义）里 stream:true 的全部 tag（diagram/map
  // slot 栏在流式期都要挂载；math 不挂 slot 栏，半截围栏按普通代码截断口径处理）。
  const l = (lang ?? '').trim().split(/\s+/)[0] ?? '';
  return routeOf(l)?.stream === true;
}

/** A streaming-mounted slot carries `data-md-raw` (the whole fenced token's
 *  raw). An OPEN fence's slot must never hydrate — its source is still growing
 *  and a later tick replaces the slot; slots from the completion render carry
 *  no data-md-raw at all and always pass. */
function streamFenceOpen(slot: HTMLElement): boolean {
  const raw = slot.getAttribute('data-md-raw');
  return raw !== null && !mapFenceClosed(raw);
}

/**
 * Streaming gate for ```map slots. Hydration happens EXACTLY ONCE, when the
 * streamed fence has actually closed: an open fence's raw grows on every
 * throttled tick, and hydrating (or re-mounting) mid-growth tore the slot
 * down per tick — the map flicker that would not die.
 *  - Open fence → return false: no hydration, no hold; the placeholder sits
 *    stable while the JSON streams in.
 *  - Closed and not yet hydrated → kick renderMapNodes and return true: the
 *    caller holds later blocks until the map has been given its chance.
 *  - Already hydrated but still loading (lazy module / tiles / silent retry) →
 *    keep holding until preview/error settles, releasing at most after
 *    DIAGRAM_HOLD_BUDGET_MS (same fallback as streamingDiagramGate — the
 *    old "kicked → release" read let text flow while the map was still
 *    spinning, 2026-11-03 field report).
 * Map render errors are invisible by design (hidden canvas + silent retry),
 * so the gate can never wedge the stream: the budget releases the text, the
 * map keeps rendering in place and lights up when done.
 */
function streamingMapGate(el: HTMLElement): boolean {
  if (!el.classList.contains('map-slot')) return false;
  if (el.getAttribute('data-map-state') !== 'loading') return false;
  if (!mapFenceClosed(el.getAttribute('data-md-raw') ?? '')) return false;
  if (!el.hasAttribute('data-processed')) {
    void renderMapNodes(el.parentElement ?? el);
    return true;
  }
  // 已 kick 但仍在 loading（模块懒加载/瓦片/静默重试）：继续 hold 到渲染
  // settle（preview/error）。原实现「kick 过即放行」——hold 只维持到渲染
  // 启动的瞬间，文字几乎必然先于图（2026-11-03 真机判例：图未渲染、图下
  // 的说明文字先出）。与 streamingDiagramGate 同款机制：hold 到 settle，
  // DIAGRAM_HOLD_BUDGET_MS 只作渲染链挂死的异常保险丝；瓦片受限时 retry
  // 链耗尽落 tilesFailed 错误终态（settle 必达的配套），图框已就绪。
  if (el.getAttribute('data-hold-released') === '1') return false;
  if (el.hasAttribute('data-hold-since')) {
    if (Date.now() - Number(el.getAttribute('data-hold-since')) >= DIAGRAM_HOLD_BUDGET_MS) {
      el.setAttribute('data-hold-released', '1');
      return false;
    }
  } else {
    el.setAttribute('data-hold-since', String(Date.now()));
  }
  return true;
}

/**
 * Streaming hydration kick for the four diagram kinds. A ```mermaid / ```puml /
 * ```chart / ```svg fence that just CLOSED starts rendering immediately — the
 * SVG paints in place instead of the slot sitting on its spinner until the
 * Completed pass. The PlantUML engine chunk (~6MB) is still pulled lazily by
 * this hydration, not at module load.
 *
 * Idempotent: the render*Nodes passes select `:not([data-processed])` slots
 * only, the open-fence filter (streamFenceOpen) keeps a still-growing fence's
 * slot out, and data-stream-kick stops a slow engine load from being re-kicked
 * on every held tick.
 */
function kickStreamingDiagram(el: HTMLElement, container: HTMLElement): void {
  const slots = el.classList.contains('svg-gallery')
    ? Array.from(el.children).filter((child): child is HTMLElement => child.classList.contains('diagram-slot'))
    : el.classList.contains('diagram-slot') ? [el] : [];
  for (const slot of slots) {
    if (slot.hasAttribute('data-processed') || slot.hasAttribute('data-stream-kick')) continue;
    if (streamFenceOpen(slot)) continue;
    slot.setAttribute('data-stream-kick', '1');
    const kind = slot.getAttribute('data-diagram-kind') as DiagramKind | null;
    const pipeline = kind ? KIND_PIPELINE[kind] : undefined;
    if (pipeline) {
      void pipeline.render(container).then(() => pipeline.bind(container));
    }
  }
}

/**
 * Streaming hydration kick + hold-gate for ```html cards. 图表/地图都有
 * 「fence 闭合即水合」的流式 gate（streamingMapGate / streamingDiagramGate），
 * html 槽漏了——水合只存在于完整渲染的 diagrams 阶段，而流式期间该阶段只在
 * settle 跑，卡片从闭合到回合结束一直转圈（2026-11-17 真机判例：原型会话
 * html 卡转圈到用户暂停才出——暂停即 Interrupted 结算触发渲染）。闭合即
 * kick（落盘 + iframe 加载）；hold 到 ready/error settle，15s 保险丝同款。
 * 导出仅供测试锁行为。
 */
export function streamingHtmlGate(el: HTMLElement): boolean {
  if (!el.classList.contains('html-slot')) return false;
  const state = el.getAttribute('data-html-state');
  if (state === 'ready' || state === 'error' || streamFenceOpen(el)) return false;
  if (!el.hasAttribute('data-processed') && !el.hasAttribute('data-stream-kick')) {
    // data-processed 一并置位：settle 的批处理（renderHtmlCards 只挑
    // :not([data-processed])）不再重复水合同一张卡。
    el.setAttribute('data-stream-kick', '1');
    el.setAttribute('data-processed', '1');
    void hydrateHtmlCard(el);
  }
  if (el.getAttribute('data-hold-released') === '1') return false;
  if (el.hasAttribute('data-hold-since')) {
    if (Date.now() - Number(el.getAttribute('data-hold-since')) >= DIAGRAM_HOLD_BUDGET_MS) {
      el.setAttribute('data-hold-released', '1');
      return false;
    }
  } else {
    el.setAttribute('data-hold-since', String(Date.now()));
  }
  return true;
}

/**
 * Streaming hold-gate for the four diagram kinds — the image-display
 * counterpart of streamingMapGate. Once a diagram fence has CLOSED, every
 * later block is held until the picture has actually painted: the user asked
 * for text below a diagram to appear only AFTER the diagram renders, never a
 * paragraph pile-up under a spinner (2026-09-23 user requirement).
 *  - Open fence → false: the placeholder sits stable, later text flows.
 *  - Closed and not yet painted → kick the render and return true (hold).
 *  - Painted (preview) or failed (error) → false: later blocks always flow.
 * A render failure can never wedge the stream — the error card is terminal
 * for the gate and carries the 重试 button; the completion render also ignores
 * gates entirely, so the tail always lands when the turn ends.
 */
function streamingDiagramGate(el: HTMLElement, container: HTMLElement): boolean {
  const slots = el.classList.contains('svg-gallery')
    ? Array.from(el.children).filter((child): child is HTMLElement => child.classList.contains('diagram-slot'))
    : el.classList.contains('diagram-slot') ? [el] : [];
  if (slots.length === 0) return false;
  const settled = (slot: HTMLElement): boolean => {
    const state = slot.getAttribute('data-state');
    if (state === 'preview' || state === 'error' || streamFenceOpen(slot)) return true;
    // 异常保险丝（不是常态放行）：渲染链必达 preview/error 终态，正常渲染
    // 秒级 settle 永远等不到这里。只有渲染链自身挂死（如引擎加载既不成功
    // 也不报错的僵尸态）才由 15s 预算救场——放行后文，图在原地继续渲染，
    // 画好后仍亮在原位（占位卡已被换掉，布局不跳）。
    if (slot.getAttribute('data-hold-released') === '1') return true;
    if (slot.hasAttribute('data-hold-since')) {
      if (Date.now() - Number(slot.getAttribute('data-hold-since')) >= DIAGRAM_HOLD_BUDGET_MS) {
        slot.setAttribute('data-hold-released', '1');
        return true;
      }
    } else {
      slot.setAttribute('data-hold-since', String(Date.now()));
    }
    return false;
  };
  if (slots.every(settled)) return false;
  kickStreamingDiagram(el, container);
  return true;
}

/**
 * Streaming hold-gate for markdown images (.md-img) — the last form in the
 * block-level serial-timing invariant. An <img> mounted earlier in the stream
 * loads asynchronously (decoding/asset fetch); without this gate the text
 * below it flows up while the picture area is still blank, and the picture
 * pops in later with a layout jump. Once an img is present BEFORE the block
 * about to be shown, every later block holds until it completes (load/error
 * both count — a broken picture is a terminal state, never a wedge).
 * Attribute fuse on the wrap, same shape as the diagram gates: budget
 * releases the text, the picture keeps loading in place.
 * Viewport-off lazy images are exempt — loading="lazy" means "not fetching
 * yet", which is not "unfinished".
 */
export function streamingImageGate(el: HTMLElement): boolean {
  const root = el.parentElement ?? el;
  let pending: HTMLImageElement | null = null;
  for (const img of Array.from(root.querySelectorAll<HTMLImageElement>('img.md-img'))) {
    if (img.complete) continue;
    const rect = img.getBoundingClientRect();
    if (rect.bottom < 0 || rect.top > window.innerHeight) continue;
    const beforeEl = img === el || el.contains(img)
      || (img.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
    if (beforeEl) { pending = img; break; }
  }
  if (!pending) return false;
  const anchor = pending.closest<HTMLElement>('.md-img-wrap') ?? pending;
  if (anchor.getAttribute('data-hold-released') === '1') return false;
  if (anchor.hasAttribute('data-hold-since')) {
    if (Date.now() - Number(anchor.getAttribute('data-hold-since')) >= DIAGRAM_HOLD_BUDGET_MS) {
      anchor.setAttribute('data-hold-released', '1');
      return false;
    }
  } else {
    anchor.setAttribute('data-hold-since', String(Date.now()));
  }
  return true;
}

// ── 流式尾部窗口（2026-11-10 Windows 活锁判例）──
// 现场证据（pure.exe 4.7.2）：66KB（v4.7.1）/107KB（v4.7.2）大消息流式期间，
// 渲染进程每拍 lexer 全文 + 生长中末块全量重渲染 + 全块重排版而饱和；
// WebView2 宿主主线程同时在 20 个透明辅助窗口上做 show/hide 同步消息循环
//（NtUserSetWindowPos/ShowWindow/WM_NCPAINT 紧循环，61% 单核、消息泵停摆、
// 全窗 Hung 70 分钟）。两把火的共同燃料是「巨型流式 DOM 反复变异」——
// 既有节流（100/160/220ms）只降频不降复杂度。治本：给流式 DOM 封顶，
// 超过 STREAM_TAIL_LIMIT 只渲染末尾窗口（在块边界切），完成渲染照常走
// 全文管线。常规尺寸消息（<32KB）零行为变化。
export const STREAM_TAIL_LIMIT = 32_000;

export interface StreamingViewSlice {
  /** 实际交给 lexer/渲染的文本（尾部窗口）。 */
  view: string;
  /** 被窗口切掉的开头字符数。 */
  elidedChars: number;
}

/** 超大流式文本的尾部视图切片：null = 全文照常渲染。切点取窗口起点之前
 *  最近的双换行块边界，保证视图以干净块开头；若按围栏标记奇偶判定视图
 *  开头落在代码围栏体内，补一行合成 ``` 使词法器看到完整块（lang 丢失只
 *  影响流式期间该块高亮，完成渲染走全文管线恢复）。 */
// [活锁刀 B · 2026-11-13] fence 行计数：旧实现 slice(0, start)（≈49K）喂
// /^[ \t]*(?:```|~~~)/gm，每 tick 一次全文 Yarr 扫描（sample 燃料之一）。
// 手写单遍行扫描等价替代：行首跳过空白后，前三个字符是 ``` (0x60) 或
// ~~~ (0x7e) 即计数。与原正则同语义——只看开头三个字符，行尾内容不限；
// 纯空白行不计数；末行无换行也结算（原 ^ 带 m 标志同样命中末行）。
function countFenceLines(text: string, end: number): number {
  let count = 0;
  let runStart = -1;
  let atLineStart = true;
  const settle = (): void => {
    if (runStart < 0) return;
    // 行内 3 个字符必须完整落在 end 之前才计数——start 可能截在行中间
    //（cut===-1 时 start=from），旧实现 slice(0, start) 天然截断，这里
    // charCodeAt 若越过 end 就会把只露出 2 个字符的行误判成 fence。
    if (runStart + 2 < end) {
      const c1 = text.charCodeAt(runStart);
      const c2 = text.charCodeAt(runStart + 1);
      const c3 = text.charCodeAt(runStart + 2);
      const fence = (c1 === 96 && c2 === 96 && c3 === 96) || (c1 === 126 && c2 === 126 && c3 === 126);
      if (fence) count++;
    }
    runStart = -1;
  };
  for (let i = 0; i < end; i++) {
    const ch = text.charCodeAt(i);
    if (atLineStart && ch !== 32 && ch !== 9) {
      runStart = i;
      atLineStart = false;
    }
    if (ch === 10) {
      settle();
      atLineStart = true;
    }
  }
  settle();
  return count;
}

/**
 * 「闭环块」边界（2026-11-16 块级流式模式）：返回已经完整闭合的前缀，供
 * streamingRender=off 的低频渲染只处理沉淀下来的块；未闭合的尾部保持原文。
 *
 * 判据用 marked/CommonMark 的块边界事实，只取两处：
 *  - 围栏之外的**空行**：它关掉前面的段落/列表/表格；
 *  - **围栏收尾行**：一个代码块在 ``` 闭合的那一刻就完整了，不必等空行。
 * 围栏内部的空行不算边界（半截代码里的空行不是块结束），所以扫描时维护
 * 围栏状态。没有可信边界时返回 ''（整段都算尾部原文）。
 */
export function closedBlockPrefix(text: string): string {
  let fence: '`' | '~' | null = null;
  let boundary = 0;
  let i = 0;
  while (i <= text.length) {
    const nl = text.indexOf('\n', i);
    const line = nl === -1 ? text.slice(i) : text.slice(i, nl);
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1][0] as '`' | '~';
      if (!fence) {
        fence = marker;
      } else if (fence === marker) {
        // 收尾围栏行本身把代码块关上：这一行结束即边界。
        fence = null;
        boundary = nl === -1 ? text.length : nl + 1;
      }
    } else if (!fence && line.trim() === '' && nl !== -1) {
      // 空行（围栏外，且这行本身已换行结束）：它前面的块全部闭合。
      // 文本末尾那个孤立的 \n 不算（段落可能还没写完，块边界的定义是
      // 「空行」，不是「行尾」）。
      boundary = nl + 1;
    }
    if (nl === -1) break;
    i = nl + 1;
  }
  return boundary > 0 ? text.slice(0, boundary) : '';
}

export function streamingViewSlice(text: string): StreamingViewSlice | null {
  if (text.length <= STREAM_TAIL_LIMIT) return null;
  const from = text.length - STREAM_TAIL_LIMIT;
  const cut = text.lastIndexOf('\n\n', from);
  const start = cut === -1 ? from : cut + 2;
  const fenceLinesBefore = countFenceLines(text, start);
  const view = text.slice(start);
  return {
    view: fenceLinesBefore % 2 === 1 ? '```\n' + view : view,
    elidedChars: start,
  };
}

/** 尾部窗口的省略提示条：占据 bubble 的 children[0]（无 data-md-raw），
 *  词法块配对从它之后开始。slice 为 null（小文本/完成态）即移除。
 *  查找走 children[0] 而非 querySelector(':scope > …')——happy-dom 对
 *  :scope 支持不稳，这里 chip 恒为首位，结构性检查即可靠。 */
function syncStreamElideChip(container: HTMLElement, slice: StreamingViewSlice | null): void {
  const first = container.children[0] as HTMLElement | undefined;
  const existing = first?.hasAttribute('data-stream-head') ? first : null;
  if (!slice) {
    existing?.remove();
    return;
  }
  let chip = existing;
  if (!chip) {
    chip = document.createElement('div');
    chip.className = 'stream-elide-head';
    chip.setAttribute('data-stream-head', '');
    container.insertBefore(chip, container.firstChild);
  }
  const kb = Math.max(1, Math.round(slice.elidedChars / 1024));
  chip.textContent = t('stream.elideHead').replace('{n}', String(kb));
}

function diffStreaming(container: HTMLElement, text: string): void {
  // 显示层归一化与完成态共用同一规则（见 normalizeCjkBlockMarkers）：流式与完成态
  // 一致，避免流式期间看到 `##标题`、完成态却渲染成 h2 的跳变。
  text = normalizeCjkBlockMarkers(text);
  ungroupStreamingSvgGalleries(container);
  // During streaming, chat.ts sets `bubble.textContent = …` for instant raw
  // feedback; that leaves a plain text node that must NOT render next to the
  // highlighted blocks below (it would duplicate every message). Drop all
  // non-element children before diffing the rendered blocks in.
  for (const child of Array.from(container.childNodes)) {
    if (child.nodeType !== Node.ELEMENT_NODE) container.removeChild(child);
  }

  // Match the finished render's whitespace handling from the very first
  // streamed frame. Block HTML marked emits contains newlines INSIDE list /
  // table / blockquote containers (`<ul>\n<li>…`); under the bubble's default
  // white-space:pre-wrap each renders as a visible blank line, and they would
  // collapse when renderMarkdown adds .md-rendered at completion — a layout
  // jump the user sees as the message "re-formatting itself" after it ends.
  // Applying the class here keeps streaming layout identical to the final one.
  container.classList.add('md-rendered');

  // 尾部窗口：超大流式文本只 lex + 渲染末尾（判例注释见 streamingViewSlice）。
  const slice = streamingViewSlice(text);
  syncStreamElideChip(container, slice);

  type Token = { type: string; raw: string; [k: string]: unknown };
  let tokens: Token[];
  try {
    // marked 18: lexer is on the Marked instance, returns top-level block tokens.
    tokens = mdStream.lexer(normalizeMapFence(slice ? slice.view : text)) as unknown as Token[];
  } catch (err) {
    // Partial markdown can occasionally trip the lexer. The old behavior kept
    // the last-frame DOM — but the SAME partial input trips the lexer again on
    // every tick until the structure closes, so the bubble froze mid-stream
    // while tokens kept arriving ("偶发中断"). Degrade instead: show the whole
    // frame as raw text so the picture keeps moving; the next tick where the
    // lexer recovers diffs back into rendered blocks, and Completed re-renders
    // the final frame through the full pipeline anyway.
    if (typeof console !== 'undefined') {
      const msg = err instanceof Error ? err.message : String(err);
      console.debug(`[markdown-ts] lexer failed len=${text.length}: ${msg} — degrading to raw text`);
    }
    container.replaceChildren();
    const raw = document.createElement('p');
    raw.className = 'stream-raw';
    // 降级路径同样受尾部窗口约束：巨型文本全量塞 textContent 每拍 O(N)，
    // 正是本次活锁的燃料形状。
    raw.textContent = slice ? slice.view : text;
    container.appendChild(raw);
    return;
  }

  // NB: we advance a separate `childIdx` (not the token index) because some
  // token types — `space`, `def` — render no element (renderBlockToken returns
  // '' and we `continue`). Indexing children by token position would drift and
  // append duplicate blocks whenever blank lines split paragraphs.
  // 尾部窗口的省略条占 children[0]（无 data-md-raw），配对从它之后开始。
  let childIdx = (container.children[0] as HTMLElement | undefined)?.hasAttribute('data-stream-head') ? 1 : 0;
  for (let ti = 0; ti < tokens.length; ti++) {
    const tk = tokens[ti];
    const oldEl = container.children[childIdx] as HTMLElement | undefined;

    // Same source slice ⇒ child is already the canonical rendering for this
    // token. Skip entirely — unless it is a still-loading ```map slot whose
    // gate holds every later block (see streamingMapGate), or a diagram slot
    // whose gate holds until the picture has painted (streamingDiagramGate).
    if (oldEl && oldEl.getAttribute('data-md-raw') === tk.raw) {
      childIdx++;
      if (streamingMapGate(oldEl)) break;
      if (streamingDiagramGate(oldEl, container)) break;
      if (streamingHtmlGate(oldEl)) break;
      if (streamingImageGate(oldEl)) break;
      continue;
    }

    // ── Streaming slot fences are append-only-stable ──
    // While the model streams a ```map / ```mermaid / ```puml / ```chart /
    // ```svg fence the token's raw grows every tick; a naive replaceChild here
    // tore down the previously mounted slot — live map, spinner, anything —
    // and mounted a fresh one. That per-tick teardown was the map flicker that
    // survived every other fix.
    // Rules: keep a mounted placeholder untouched while the fence is still
    // open (it renders as a plain loading card); once the fence CLOSES, a
    // differing raw replaces it exactly once — then the map gate hydrates +
    // holds, and kickStreamingDiagram starts the diagram render in place.
    const tokenLang = typeof (tk as { lang?: unknown }).lang === 'string'
      ? ((tk as { lang?: unknown }).lang as string)
      : '';
    if (tk.type === 'code' && slotFenceLang(tokenLang)) {
      const closed = mapFenceClosed(tk.raw);
      const isMapSlot = routeOf(tokenLang)?.kind === 'map';
      const oldIsSlot = isMapSlot
        ? !!oldEl?.classList.contains('map-slot')
        : !!(oldEl && (oldEl.classList.contains('diagram-slot') || oldEl.classList.contains('svg-gallery')));
      if (oldEl && oldIsSlot && (!closed || oldEl.getAttribute('data-md-raw') === tk.raw)) {
        childIdx++;
        if (streamingMapGate(oldEl)) break;
        if (streamingDiagramGate(oldEl, container)) break;
        if (streamingImageGate(oldEl)) break;
        continue;
      }
      // No mounted slot yet + open fence → fall through and mount the plain
      // placeholder; the gate will not hydrate it until the fence closes.
    }

    // Render EVERY token — including the still-growing last one — through the
    // same block pipeline the completed render uses. marked's lexer already
    // assigns stable block types to partial input (`# Hea` is a heading, an
    // opened ``` fence is a code block, `- it` is a list), so the user watches
    // the real formatted block grow in place. Rendering the last token as raw
    // plain text instead (the old design) is what produced the "one version,
    // then another" jump: the tail of the message looked like unformatted
    // markdown during the stream and snapped into a different layout at
    // completion. Inherent streaming latency remains — `**bold` stays literal
    // until the closing `**` arrives, exactly like ChatGPT/Claude.
    // 单块渲染失败只降级这一块（2026-11-16 bug2 二刀）：此前一个块
    // （畸形围栏 / 图卡数据 / hljs 之外的渲染分支）抛错会让整帧丢弃、后面的
    // 内容全部停滞在上一帧；用户看到的就是源码与已渲染内容长期混杂。这里
    // 把该块按原文落成 stream-raw，后续块继续正常渲染，完成态再整体重绘。
    let html: string;
    try {
      html = renderBlockToken(tk);
    } catch (err) {
      if (typeof console !== 'undefined') {
        const msg = err instanceof Error ? err.message : String(err);
        console.debug(`[markdown-ts] block render failed (raw fallback, len=${tk.raw.length}): ${msg}`);
      }
      const rawEl = document.createElement('p');
      rawEl.className = 'stream-raw';
      rawEl.textContent = tk.raw;
      rawEl.setAttribute('data-md-raw', tk.raw);
      if (oldEl) container.replaceChild(rawEl, oldEl);
      else container.appendChild(rawEl);
      childIdx++;
      continue;
    }
    if (!html) continue;
    const tmp = document.createElement('div');
    tmp.innerHTML = html;
    const newEl = tmp.firstElementChild as HTMLElement | null;
    if (!newEl) continue;
    newEl.setAttribute('data-md-raw', tk.raw);
    // A multi-SVG fence mounts a gallery wrapper; each child slot needs the
    // token raw too so streamFenceOpen can vet them individually.
    if (newEl.classList.contains('svg-gallery')) {
      for (const child of Array.from(newEl.children)) child.setAttribute('data-md-raw', tk.raw);
    }

    // Highlight freshly-mounted code blocks only. Pre-existing hljs spans on
    // unchanged siblings are left intact.
    // A growing code block is re-rendered (and would be re-highlighted) on
    // every throttled tick; hljs on a multi-hundred-KB block (a whole HTML
    // file as one fence) can take hundreds of ms per tick, saturating the
    // main thread and freezing the app. Skip streaming hljs above a size
    // threshold — the completion render (renderMarkdown) highlights it once.
    // 长代码块现在包在 .code-fold 壳里（2026-11-16），所以要往下找 pre>code。
    const streamCodeEl = newEl.tagName === 'PRE'
      ? newEl.firstElementChild as HTMLElement | null
      : newEl.querySelector<HTMLElement>('pre > code');
    if (streamCodeEl?.tagName === 'CODE') {
      if (streamCodeEl.textContent && streamCodeEl.textContent.length <= STREAM_HLJS_SKIP_ABOVE) {
        try {
          hljs.highlightElement(streamCodeEl);
        } catch { /* keep raw text on parser failure */ }
      }
    }

    if (oldEl) container.replaceChild(newEl, oldEl);
    else container.appendChild(newEl);
    childIdx++;
    // A freshly mounted ```map slot closes the gate: hold every later token
    // until the map has actually painted (data-map-state → preview/error).
    if (streamingMapGate(newEl)) break;
    // Same for the four diagram kinds: a closed fence renders right here and
    // holds the text below it until the picture is on screen (or the render
    // definitively failed) — 2026-09-23 user requirement.
    if (streamingDiagramGate(newEl, container)) break;
    // Same for markdown images: an unfinished picture holds every later block
    // until it completes (2026-11-03 时序不变量，形式无关).
    if (streamingImageGate(newEl)) break;
  }

  // Trim trailing old children beyond the elements we just reconciled (rare
  // during stream — usually only happens if the LLM deletes content).
  while (container.children.length > childIdx) {
   container.removeChild(container.lastElementChild!);
  }
  // Group adjacent SVG slots immediately in the streaming DOM. The next diff
  // pass ungroups only these generated galleries, while a gallery representing
  // one multi-root fence keeps its data-md-raw wrapper and remains stable.
  groupAdjacentSvgSlots(container);
  // Bind slot controls (retry / download / expand / source-toggle) for slots
  // mounted during streaming. The completed render pipeline binds these too,
  // but a slot that errors MID-STREAM shows its 重试 button right now — with
  // no listener it was dead weight. Both binders are idempotent (per-slot
  // data attributes), so re-running per tick is safe.
  bindMapControls(container);
  bindHtmlControls(container);
  bindDiagramControls(container);
  mountLottieNodes(container);
}

/**
 * Render a single top-level block token through the streaming-mode Marked
 * instance's parser.
 *
 * NB: we must go through `mdStream.parser([token])` rather than calling
 * `streamRenderer[token.type](token)` directly — marked 18 renderer methods
 * reach for `this.parser` (set by the Parser during a real parse pass), so
 * invoking them standalone throws and would degrade every paragraph/heading/
 * list block to a raw <p> during streaming (no inline bold/italic/code).
 */
function renderBlockToken(token: { type: string; raw: string; [k: string]: unknown }): string {
  try {
    const out = mdStream.parser([token as import('marked').Token]) as string;
    if (out && out.trim()) return out;
  } catch { /* fall through */ }
  // Fallback: render the raw text as a non-styled paragraph. Some token types
  // emit whitespace-only artifacts that don't carry visible content. The
  // bubble is already white-space:normal (md-rendered) during streaming, so
  // the fallback needs explicit pre-wrap to keep multi-line raw newlines
  // visible instead of collapsing them to spaces.
  if (!token.raw.trim()) return '';
  return `<p class="stream-raw">${esc(String(token.raw))}</p>`;
}

/**
 * Throttled renderer for in-progress assistant messages. Call on every
 * TokenDelta — renders the bubble at most once per 100ms.
 *
 * Leading-edge throttle: the first token renders immediately, subsequent
 * tokens arriving inside the window coalesce into a single render scheduled
 * at the window boundary (with the LATEST text). The old trailing-edge
 * design (reset-the-timer-on-every-call) meant a continuous stream never
 * actually rendered until it paused — the bubble stayed raw text.
 *
 * Internals re-render only the top-level DOM blocks whose source changed,
 * leaving closed/complete blocks (e.g. already-closed ```fenced code```)
 * frozen — no re-parse, no hljs re-tag, no DOM thrash.
 *
 * `onRendered` (optional) fires after a render pass commits — use it to
 * re-sync scroll position, since diffStreaming mutates content up to 100ms
 * after the token that triggered it.
 */

// ── 工作台渲染闸（2026-11-12 Agent 工作台设计 §3.5）──
// 工作台全开时 chat 被挤到 0 宽不可见——此时流式 DOM 渲染挂起：token 照收
// （latestText 已更新、节流账不动），DOM 不画；关闭后的下一拍一次追平。
// 推迟不丢弃（打字优先退避同款哲学）；不然流式回合 + 工作台双开 = 两份
// 活跃 DOM 同步重排，正是第三轮 Windows 活锁的形状。
// gate 由 main.ts 注入（markdown.ts 不反向依赖 UI 模块）。半开过渡期
// （width 动画中 chat 还看得见）gate 为 false，照常渲染。
const RENDER_GATE_RETRY_MS = 250;
let streamingRenderGate: (() => boolean) | null = null;

export function setStreamingRenderGate(gate: (() => boolean) | null): void {
  streamingRenderGate = gate;
}

// ── 性能埋点（2026-11-13 活锁三刀后的量化收尾）──
export function scheduleStreamingRender(
  text: string,
  container: HTMLElement,
  onRendered?: () => void,
): void {
  const state = streamStateFor(container);
  if (state.lastRenderedText === text) return;
  state.latestText = text;

  const doRender = () => {
    state.timer = undefined;
    // 闸下空转一拍：工作台还开着就继续推迟（数据已在 latestText 里），
    // 关闭工作台后这一拍自然追平——无需任何显式 resume 调用。
    if (streamingRenderGate?.()) {
      state.timer = window.setTimeout(doRender, RENDER_GATE_RETRY_MS);
      return;
    }
    // Render the newest text the throttle window has seen, not the snapshot
    // from when the timer was scheduled (tokens keep arriving meanwhile).
    const latest = state.latestText;
    const startedAt = Date.now();
    try {
      diffStreaming(container, latest);
    } catch (err) {
      // A failed frame must not poison the schedule loop: lastRenderedText
      // stays behind, so the next token retries this frame with newer text.
      state.renderCostMs = Date.now() - startedAt;
      if (typeof console !== 'undefined') {
        const msg = err instanceof Error ? err.message : String(err);
        console.debug(`[markdown-ts] streaming render failed; keeping last frame: ${msg}`);
      }
      return;
    }
    state.renderCostMs = Date.now() - startedAt;
    state.lastRenderedText = latest;
    state.lastRenderTime = Date.now();
    onRendered?.();
  };

  const elapsed = Date.now() - state.lastRenderTime;
  const throttleMs = streamRenderThrottleMs(state.latestText.length, state.renderCostMs);
  // 闸挂起：只保一个 250ms 重试拍在队列里（4 次/秒的空转 gate 检查，
  // Windows 活锁判例意下高频预算是重活不是 no-op），token 之间的节流账
  // 照旧——关闭后的首拍按 elapsed>=throttleMs 直接走 leading edge。
  if (streamingRenderGate?.()) {
    if (state.timer == null) state.timer = window.setTimeout(doRender, RENDER_GATE_RETRY_MS);
    return;
  }
  if (elapsed >= throttleMs) {
    // Leading edge (or first token): render immediately.
    if (state.timer != null) {
      clearTimeout(state.timer);
      state.timer = undefined;
    }
    doRender();
    return;
  }

  // Inside the window: coalesce into one render at the boundary, always
  // carrying the newest text (doRender reads state.latestText).
  if (state.timer == null) {
    state.timer = window.setTimeout(doRender, throttleMs - elapsed);
  }
}

/**
 * Cancel any pending streaming render for `container`. Must be called from
 * the Completed event handler before/after handing off to renderMarkdown,
 * so a late-firing throttled tick cannot race against the final pipeline.
 */
export function flushStreamingRender(container: HTMLElement): void {
  const state = streamStates.get(container);
  if (!state) return;
  if (state.timer != null) {
    clearTimeout(state.timer);
    state.timer = undefined;
  }
  if (state.latestText !== state.lastRenderedText) {
    diffStreaming(container, state.latestText);
    state.lastRenderedText = state.latestText;
    state.lastRenderTime = Date.now();
  }
}

export function cancelStreamingRender(container: HTMLElement): void {
  const state = streamStates.get(container);
  if (!state) return;
  if (state.timer != null) {
    clearTimeout(state.timer);
    state.timer = undefined;
  }
  // Wipe lastRenderedText so any stray scheduleStreamingRender() calls still
  // no-op on the now-finalized bubble; reset the throttle clock so a fresh
  // stream on this bubble starts with an immediate render.
  state.lastRenderedText = '';
  state.lastRenderTime = 0;
  state.renderCostMs = 0;
}

// ── 块级流式渲染（streamingRender=false 时的形态，2026-11-16）──────────
// 背景：关掉流式渲染原本是「每 token 全文 textContent」——长消息下每个 token
// 都整条重排（O(N²) 排版），而且一屏 `## ** ``` 源码。现在改成：
//   • 已闭合的块按正常管线渲染（和「开」同一条 marked/diff 路径），
//     频率压到每块一次（最小间隔 BLOCK_RENDER_THROTTLE_MS 合并）；
//   • 还没闭合的尾段保持原文，逐 token 只 append 增量文本节点；
//   • 完成时仍由 renderMarkdown 全量重绘，不留任何中间态。
// 成本：每闭合一块一次 O(N) lexer + 该块渲染；尾段 append 是 O(delta)。
// 比原来的「每 token 全文 textSet」在长消息上便宜一个数量级。
const BLOCK_RENDER_THROTTLE_MS = 400;

interface BlockRenderState {
  timer?: number;
  /** 最新累计文本（token 可能比渲染更快）。 */
  latestText: string;
  /** 最近一次算出的闭合前缀（命中缓存，避免每 token 全量扫一遍）。 */
  currentPrefix: string;
  /** 最近一次已渲染的闭合前缀（'' = 还没渲染过任何块）。 */
  renderedPrefix: string;
  lastRenderTime: number;
  /** 未闭合尾段的容器（原文直出，逐 token 增量 append）。 */
  tailEl?: HTMLElement;
  tailText: string;
}

const blockStates = new WeakMap<HTMLElement, BlockRenderState>();

function blockStateFor(container: HTMLElement): BlockRenderState {
  let state = blockStates.get(container);
  if (!state) {
    state = { latestText: '', currentPrefix: '', renderedPrefix: '', lastRenderTime: 0, tailText: '' };
    blockStates.set(container, state);
  }
  return state;
}

/** 渲染闭合前缀（内部）：尾段容器先摘下来，避免 diff 把它当成一个块。 */
function renderBlockPrefix(container: HTMLElement, state: BlockRenderState, prefix: string): void {
  const tail = state.tailEl;
  tail?.remove();
  try {
    diffStreaming(container, prefix);
  } catch (err) {
    // 失败帧不进阶 prefix 账：下一块到达或完成态全量渲染会再试。
    if (typeof console !== 'undefined') {
      const msg = err instanceof Error ? err.message : String(err);
      console.debug(`[markdown-ts] block render failed; keeping last frame: ${msg}`);
    }
    if (tail) container.appendChild(tail);
    return;
  }
  state.renderedPrefix = prefix;
  state.lastRenderTime = Date.now();
  if (tail) container.appendChild(tail);
}

function updateRawTail(container: HTMLElement, state: BlockRenderState, tailText: string): void {
  if (!tailText) {
    state.tailEl?.remove();
    state.tailEl = undefined;
    state.tailText = '';
    return;
  }
  if (tailText === state.tailText && state.tailEl?.isConnected) return;
  let el = state.tailEl;
  if (!el || !el.isConnected) {
    el = document.createElement('div');
    el.className = 'stream-block-tail';
    el.setAttribute('data-stream-tail', '');
    container.appendChild(el);
    state.tailEl = el;
    state.tailText = '';
  }
  // 只 append 新增部分：长段落逐 token 重写文本节点是 O(N²)。
  if (tailText.startsWith(state.tailText)) {
    if (tailText.length > state.tailText.length) {
      el.appendChild(document.createTextNode(tailText.slice(state.tailText.length)));
    }
  } else if (el.textContent !== tailText) {
    el.textContent = tailText;
  }
  state.tailText = tailText;
}

/**
 * 块级流式渲染入口（chat.ts 在 streamingRender=false 时调用）：
 * 每次 token 只更新尾段原文；新闭合的块按 BLOCK_RENDER_THROTTLE_MS 合并后
 * 渲染一次。渲染失败保持上一帧，不退回整条源码。
 */
export function scheduleBlockRender(
  text: string,
  container: HTMLElement,
  onRendered?: () => void,
): void {
  const state = blockStateFor(container);
  const previous = state.latestText;
  state.latestText = text;
  // 块边界只可能随换行出现：没有新换行的 token 复用上一拍的前缀（避免把
  // 全文重新扫一遍）；文本被整体替换（少见）时无条件重算。
  const appended = text.startsWith(previous) ? text.slice(previous.length) : text;
  if (appended.includes('\n') || !text.startsWith(previous)) {
    state.currentPrefix = closedBlockPrefix(text);
  }
  const prefix = state.currentPrefix;
  updateRawTail(container, state, text.slice(prefix.length));

  if (prefix === state.renderedPrefix) {
    onRendered?.();
    return;
  }
  const doRender = (): void => {
    state.timer = undefined;
    const currentPrefix = closedBlockPrefix(state.latestText);
    if (currentPrefix === state.renderedPrefix) {
      onRendered?.();
      return;
    }
    renderBlockPrefix(container, state, currentPrefix);
    updateRawTail(container, state, state.latestText.slice(currentPrefix.length));
    onRendered?.();
  };
  const elapsed = Date.now() - state.lastRenderTime;
  if (elapsed >= BLOCK_RENDER_THROTTLE_MS) {
    if (state.timer != null) {
      clearTimeout(state.timer);
      state.timer = undefined;
    }
    doRender();
    return;
  }
  if (state.timer == null) {
    state.timer = window.setTimeout(doRender, BLOCK_RENDER_THROTTLE_MS - elapsed);
  }
  onRendered?.();
}

/** 完成/中断前的收口：清掉待跑的那一拍并丢弃尾段状态（全量渲染会换掉 DOM）。 */
export function cancelBlockRender(container: HTMLElement): void {
  const state = blockStates.get(container);
  if (!state) return;
  if (state.timer != null) {
    clearTimeout(state.timer);
    state.timer = undefined;
  }
  // 尾段原文节点随状态一起收掉：状态没了就没人再更新它，留着只会是一截
  // 永远停在那一刻的残影（收口路径紧随其后的全量渲染会重建整个气泡）。
  state.tailEl?.remove();
  state.tailEl = undefined;
  state.tailText = '';
  state.renderedPrefix = '';
  state.lastRenderTime = 0;
  blockStates.delete(container);
}

/** 段收口（工具行插入前 / 完成前）用：立刻把最新全文渲染一次，尾段不再留
 *  原文——下一段文本会开新气泡，这条气泡已经定型。 */
export function flushBlockRender(container: HTMLElement): void {
  const state = blockStates.get(container);
  if (!state) return;
  if (state.timer != null) {
    clearTimeout(state.timer);
    state.timer = undefined;
  }
  state.tailEl?.remove();
  state.tailEl = undefined;
  state.tailText = '';
  try {
    diffStreaming(container, state.latestText);
    state.renderedPrefix = state.latestText;
  } catch (err) {
    if (typeof console !== 'undefined') {
      const msg = err instanceof Error ? err.message : String(err);
      console.debug(`[markdown-ts] block flush failed; keeping last frame: ${msg}`);
    }
  }
}

// ── Theme coupling ──
// settings.ts toggles `[data-theme]` on <html>. hljs colors are CSS-overridden
// in styles.css via [data-theme="dark"] rules — no re-render needed there.
// Mermaid SVG colors are baked in at render time, so we re-render every
// .mermaid-slot on the page when the theme flips.

if (typeof document !== 'undefined') {
  document.addEventListener('pure:theme-changed', async () => {
    mermaidInitTheme = null; // force re-init on next mermaid call
    // 主题切换的 SVG 全部作废(颜色烘焙在渲染结果里);缓存 key 虽含主题,
    // 旧主题条目留着只是占内存。
    diagramSvgCache.clear();
    // 只立即重渲当前可见的 slots(活跃会话);隐藏的暖会话 host 只标脏
    // (data-theme-stale),等它被激活时由 rehydrateThemeStaleDiagrams 补渲。
    // 此前全 document 重渲:多个暖会话的图全量重跑引擎,主题切换肉眼卡顿。
    const isHidden = (slot: HTMLElement): boolean => slot.offsetParent === null;
    const prepare = (slot: HTMLElement, selector: string, staleTarget: string): void => {
      nextDiagramRenderVersion(slot);
      slot.removeAttribute('data-processed');
      const target = slot.querySelector<HTMLElement>(staleTarget);
      if (target) target.innerHTML = '';
      if (isHidden(slot)) {
        slot.setAttribute('data-theme-stale', selector);
      } else {
        slot.setAttribute('data-state', 'loading');
      }
    };
    const visibleOf = (selector: string): HTMLElement[] =>
      Array.from(document.querySelectorAll<HTMLElement>(selector)).filter((slot) => !isHidden(slot));

    // echarts charts also bake colors at render time — re-render every chart
    // slot so they follow the theme (the old instance is disposed inside
    // renderEchartInto before the new one renders).
    const chartSlots = Array.from(document.querySelectorAll<HTMLElement>('.chart-slot[data-state="preview"]'));
    for (const slot of chartSlots) prepare(slot, '.chart-slot', '.chart-target');
    if (visibleOf('.chart-slot').length > 0) {
      await renderChartNodes(document.body);
      bindVectorPopup(document.body);
    }
    // PlantUML SVGs bake their palette at render time too (the engine has its
    // own dark mode), so every puml preview is re-rendered from source.
    const pumlSlots = Array.from(document.querySelectorAll<HTMLElement>('.puml-slot'));
    for (const slot of pumlSlots) prepare(slot, '.puml-slot', '.puml-target');
    if (visibleOf('.puml-slot').length > 0) {
      await renderPumlNodes(document.body);
      bindVectorPopup(document.body);
    }

    const all = Array.from(document.querySelectorAll<HTMLElement>('.mermaid-slot'));
    for (const slot of all) {
      const target = slot.querySelector<HTMLElement>('.mermaid-target');
      nextDiagramRenderVersion(slot);
      slot.removeAttribute('data-processed');
      if (target) target.innerHTML = '';
      if (isHidden(slot)) {
        slot.setAttribute('data-theme-stale', '.mermaid-slot');
      } else {
        slot.setAttribute('data-state', 'loading');
      }
    }
    if (visibleOf('.mermaid-slot').length > 0) {
      await renderMermaidNodes(document.body);
    }
    bindDiagramControls(document.body);
    bindMermaidPopup(document.body);
    bindVectorPopup(document.body);
  });
}

/** 补渲主题切换时被标脏(data-theme-stale)的 diagram slots。会话从隐藏
 *  暖 host 激活(或 park 节点重挂)时由宿主调用——那时它们才第一次以新
 *  主题上屏。幂等:无脏标记时是空操作。 */
export async function rehydrateThemeStaleDiagrams(container: HTMLElement): Promise<void> {
  const stale = Array.from(container.querySelectorAll<HTMLElement>('[data-theme-stale]'));
  if (stale.length === 0) return;
  const kinds = new Set<string>();
  for (const slot of stale) {
    const selector = slot.getAttribute('data-theme-stale') ?? '';
    slot.removeAttribute('data-theme-stale');
    slot.setAttribute('data-state', 'loading');
    if (selector) kinds.add(selector);
  }
  for (const selector of kinds) {
    if (selector === '.puml-slot') {
      await renderPumlNodes(container);
    } else if (selector === '.chart-slot') {
      await renderChartNodes(container);
    } else if (selector === '.mermaid-slot') {
      await renderMermaidNodes(container);
    }
  }
  bindDiagramControls(container);
  bindMermaidPopup(container);
  bindVectorPopup(container);
}

// ── Click-to-expand diagram viewer ──

function bindDiagramActivation(
  target: HTMLElement,
  getDiagram: () => HTMLElement | null,
  activation: 'click' | 'dblclick' = 'click',
): void {
  if (target.hasAttribute('data-popup-bound')) return;
  target.setAttribute('data-popup-bound', 'true');
  target.setAttribute('role', 'button');
  target.setAttribute('tabindex', '0');
  target.setAttribute('aria-label', t('diagram.openViewer'));
  const open = (event?: Event) => {
    // Let interactive descendants keep their own behavior (links inside a
    // rendered SVG must navigate, not open the viewer). The activation target
    // itself carries role="button" (for keyboard access), so only a hit on a
    // DIFFERENT interactive element underneath suppresses the viewer — a click
    // on the target or its picture content always opens it.
    const clicked = event?.target as Element | null;
    if (clicked && typeof clicked.closest === 'function') {
      const hit = clicked.closest('a[href], button, [role="button"]');
      // A generated SVG may use links or role="button" on individual shapes.
      // For the diagram's dblclick affordance the whole picture must remain
      // enlargable; otherwise only those particular SVGs intermittently ignore
      // the gesture depending on where the pointer lands.
      if (hit && hit !== target && activation !== 'dblclick') return;
    }
    const diagram = getDiagram();
    if (diagram) showDiagramViewer(diagram);
  };
  target.addEventListener(activation, (event) => open(event));
  target.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    open();
  });
}

function bindDiagramControls(container: HTMLElement): void {
  for (const slot of Array.from(container.querySelectorAll<HTMLElement>('.diagram-slot'))) {
    if (slot.hasAttribute('data-controls-bound')) continue;
    slot.setAttribute('data-controls-bound', 'true');
    // Every slot has a single 下载图片 action: all four diagram kinds are
    // locally-rendered SVGs to rasterize.
    for (const button of Array.from(slot.querySelectorAll<HTMLButtonElement>('.diagram-download-btn'))) {
      button.addEventListener('click', () => {
        void exportDiagramPng(slot);
      });
    }
    slot.addEventListener('click', (event) => {
      if (!(event.target as Element | null)?.closest('.diagram-retry')) return;
      const kind = slot.getAttribute('data-diagram-kind');
      const target = slot.querySelector<HTMLElement>('.diagram-preview');
      if (!kind || !target) return;
      // 重试重挂前显式回收在册 echarts 实例（innerHTML 清空不解除注册——
      // 僵尸实例的 ResizeObserver 继续打火，下一次 init 撞已注册即死循环）。
      echartsChartMod?.disposeChartTarget(target as HTMLElement);
      slot.removeAttribute('data-processed');
      target.innerHTML = '';
      setDiagramState(slot, 'loading');
      const host = slot.parentElement ?? slot;
      const pipeline = KIND_PIPELINE[kind as DiagramKind];
      if (pipeline) void pipeline.render(host).then(() => pipeline.bind(host));
    });
  }
}

function bindMermaidPopup(container: HTMLElement): void {
  const slots = container.matches('.mermaid-slot')
    ? [container]
    : Array.from(container.querySelectorAll<HTMLElement>('.mermaid-slot[data-state="preview"]'));
  for (const slot of Array.from(slots)) {
    const target = slot.querySelector<HTMLElement>('.mermaid-target');
    if (!target) continue;
    bindDiagramActivation(target, () => {
      const svg = target.querySelector('svg');
      return svg?.cloneNode(true) as HTMLElement | null;
    });
  }
}

function bindVectorPopup(container: HTMLElement): void {
  // Every svg-rendered preview (```svg blocks, ```chart charts and locally
  // rendered ```puml diagrams) opens the enlarged pan/zoom viewer on
  // double-click; a single click stays a natural selection gesture. The
  // floating 下载图片 button handles exports.
  const targets = container.querySelectorAll<HTMLElement>(
    '.svg-slot[data-state="preview"] .svg-target, .chart-slot[data-state="preview"] .chart-target, .puml-slot[data-state="preview"] .puml-target',
  );
  for (const target of Array.from(targets)) {
    bindDiagramActivation(target, () => {
      const svg = target.querySelector('svg');
      return svg?.cloneNode(true) as HTMLElement | null;
    }, 'dblclick');
  }
}

/**
 * Inline markdown images (```![alt](src)```) get the same enlarged-viewer
 * treatment as diagram slots: double-click (or Enter/Space) opens the image in
 * the pan/zoom viewer. The activation target is the whole `.md-img-wrap`
 * wrapper so a double-click anywhere on the picture — not just the <img>
 * pixel box — opens the viewer.
 */
function bindMdImagePopup(container: HTMLElement): void {
  const wraps = container.matches('.md-img-wrap')
    ? [container]
    : Array.from(container.querySelectorAll<HTMLElement>('.md-img-wrap'));
  for (const wrap of wraps) {
    const img = wrap.querySelector<HTMLImageElement>('.md-img');
    if (!img) continue;
    bindDiagramActivation(wrap, () => img.cloneNode(true) as HTMLElement, 'dblclick');
  }
}

// ```paint has no SVG root for bindVectorPopup to clone — the viewer gets a
// data-URL <img> of the canvas instead (same path the md-image popup uses; the
// viewer's SVG-only sizing pass early-returns on non-SVG content).
function bindPaintPopup(container: HTMLElement): void {
  const targets = container.matches('.paint-slot .paint-target')
    ? [container]
    : Array.from(container.querySelectorAll<HTMLElement>('.paint-slot[data-state="preview"] .paint-target'));
  for (const target of targets) {
    bindDiagramActivation(target, () => {
      const canvas = target.querySelector<HTMLCanvasElement>('canvas');
      if (!canvas) return null;
      const url = paintCanvasToDataUrl(canvas);
      if (!url) return null;
      const img = document.createElement('img');
      img.src = url;
      img.alt = t('diagram.openViewer');
      return img;
    }, 'dblclick');
  }
}

// Tracks the active diagram viewer's cleanup so opening a new viewer releases
// the previous one's window/document listeners (a leak when only `.remove()`
// was called on the old overlay).
let activeViewerCleanup: (() => void) | null = null;

export function normalizeViewerDiagramSize(el: HTMLElement): void {
  const svg = el instanceof SVGSVGElement
    ? el
    : el.querySelector<SVGSVGElement>('svg');
  if (!svg) return;

  // ECharts (zrender's SVG painter) stamps `position:absolute;left:0;top:0`
  // inline on the svg root. Inside the fixed viewer that takes the chart out
  // of flow: the white wrapper then shrink-wraps to its own 40px padding and
  // shows up as a stray white square pinned to the chart's top-left corner
  // while the chart itself overflows the card. Restore in-flow layout so the
  // wrapper actually wraps the chart (mermaid/puml/svg-block roots carry no
  // positioning here, so for them this is a no-op).
  svg.style.position = 'static';

  const viewBox = svg.getAttribute('viewBox')?.trim().split(/[\s,]+/).map(Number);
  const viewBoxWidth = viewBox && viewBox.length === 4 && Number.isFinite(viewBox[2]) && viewBox[2] > 0 ? viewBox[2] : null;
  const viewBoxHeight = viewBox && viewBox.length === 4 && Number.isFinite(viewBox[3]) && viewBox[3] > 0 ? viewBox[3] : null;
  const width = svg.getAttribute('width')?.trim().toLowerCase() ?? null;
  const height = svg.getAttribute('height')?.trim().toLowerCase() ?? null;
  const numericLength = (value: string | null): number | null => {
    const match = value?.match(/^(\d+(?:\.\d+)?)(?:px)?$/);
    return match ? Number(match[1]) : null;
  };
  const attrWidth = numericLength(width);
  const attrHeight = numericLength(height);
  const canvasWidth = viewBoxWidth ?? attrWidth ?? 800;
  const canvasHeight = viewBoxHeight ?? attrHeight ?? 600;

  // A standalone SVG with width/height="100%" relies on the preview's CSS
  // containing block. Once moved into the fixed viewer that percentage can
  // resolve to zero (or to the wrapper's shrink-to-fit width), leaving a blank
  // overlay. Give percentage/auto dimensions a concrete canvas, while
  // preserving numeric SVG dimensions when no viewBox is available.
  if (!width || width === '100%' || width === 'auto') {
    svg.style.width = `${canvasWidth}px`;
  }
  if (!height || height === '100%' || height === 'auto') {
    svg.style.height = `${canvasHeight}px`;
  }
}

function showDiagramViewer(el: HTMLElement): void {
  // Remove any existing viewer (and never stack a repair-diff on top of it)
  activeRepairDiffCleanup?.();
  activeViewerCleanup?.();
  const existing = document.querySelector('.mermaid-viewer-overlay');
  if (existing) existing.remove();

  const ZOOM_MIN = 0.2;
  const ZOOM_MAX = 10;
  const ZOOM_STEP = 0.25;

  let zoom = 1;
  let panX = 0;
  let panY = 0;
  let dragging = false;
  let didDrag = false;
  let dragStartX = 0;
  let dragStartY = 0;
  let panStartX = 0;
  let panStartY = 0;
  let fitZoom = 1;

  // ── Overlay ──
  const overlay = document.createElement('div');
  overlay.className = 'mermaid-viewer-overlay';

  // ── SVG wrapper ──
  const svgWrap = document.createElement('div');
  svgWrap.className = 'mermaid-viewer-svg-wrap';
  normalizeViewerDiagramSize(el);
  svgWrap.appendChild(el);
  overlay.appendChild(svgWrap);

  // ── Close button (fixed top-right) ──
  const closeBtn = document.createElement('button');
  closeBtn.className = 'mermaid-viewer-close';
  closeBtn.innerHTML = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>';
  closeBtn.title = 'Close (Esc)';
  closeBtn.addEventListener('click', () => cleanup());
  overlay.appendChild(closeBtn);

  // ── Controls bar (fixed bottom-center) ──
  const ctrlBar = document.createElement('div');
  ctrlBar.className = 'mermaid-viewer-controls';

  const zoomOutBtn = document.createElement('button');
  zoomOutBtn.className = 'mermaid-viewer-zoom-btn';
  zoomOutBtn.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/><line x1="8" y1="11" x2="14" y2="11"/></svg>';
  zoomOutBtn.title = 'Zoom out';

  const zoomPct = document.createElement('span');
  zoomPct.className = 'mermaid-viewer-zoom-pct';

  const zoomInBtn = document.createElement('button');
  zoomInBtn.className = 'mermaid-viewer-zoom-btn';
  zoomInBtn.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/><line x1="8" y1="11" x2="14" y2="11"/><line x1="11" y1="8" x2="11" y2="14"/></svg>';
  zoomInBtn.title = 'Zoom in';

  const zoomResetBtn = document.createElement('button');
  zoomResetBtn.className = 'mermaid-viewer-zoom-btn';
  zoomResetBtn.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="1 4 1 10 7 10"/><polyline points="23 20 23 14 17 14"/><path d="M20.49 9A9 9 0 0 0 5.64 5.64L1 10m22 4l-4.64 4.36A9 9 0 0 1 3.51 15"/></svg>';
  zoomResetBtn.title = 'Reset zoom';

  ctrlBar.appendChild(zoomOutBtn);
  ctrlBar.appendChild(zoomPct);
  ctrlBar.appendChild(zoomInBtn);
  ctrlBar.appendChild(zoomResetBtn);
  overlay.appendChild(ctrlBar);

  // ── Apply transform ──
  const applyTransform = () => {
    svgWrap.style.transform = `translate(${panX}px, ${panY}px) scale(${zoom})`;
    zoomPct.textContent = `${Math.round(zoom * 100)}%`;
  };

  // ── Fit to viewport ──
  const fitToViewport = () => {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const elW = el.getBoundingClientRect().width || 800;
    const elH = el.getBoundingClientRect().height || 600;
    const wrapPad = 40; // 20px padding * 2 on svgWrap
    const pad = 80;
    const scaleX = (vw - pad * 2 - wrapPad) / elW;
    const scaleY = (vh - pad * 2 - wrapPad) / elH;
    fitZoom = Math.min(scaleX, scaleY, 2);
    zoom = fitZoom;
    panX = (vw - (elW + wrapPad) * zoom) / 2;
    panY = (vh - (elH + wrapPad) * zoom) / 2;
    applyTransform();
    svgWrap.classList.add('ready');
  };

  // ── Pan handlers ──
  const onMouseDown = (e: MouseEvent) => {
    if (e.button !== 0) return;
    dragging = true;
    didDrag = false;
    dragStartX = e.clientX;
    dragStartY = e.clientY;
    panStartX = panX;
    panStartY = panY;
    overlay.classList.add('grabbing');
  };

  const onMouseMove = (e: MouseEvent) => {
    if (!dragging) return;
    if (!didDrag && (Math.abs(e.clientX - dragStartX) > 3 || Math.abs(e.clientY - dragStartY) > 3)) {
      didDrag = true;
    }
    panX = panStartX + (e.clientX - dragStartX);
    panY = panStartY + (e.clientY - dragStartY);
    applyTransform();
  };

  const onMouseUp = () => {
    if (!dragging) return;
    dragging = false;
    overlay.classList.remove('grabbing');
  };

  overlay.addEventListener('mousedown', onMouseDown);
  window.addEventListener('mousemove', onMouseMove);
  window.addEventListener('mouseup', onMouseUp);

  // ── Zoom handlers ──
  const zoomAt = (factor: number, cx: number, cy: number) => {
    const newZoom = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, factor));
    if (newZoom === zoom) return;
    const ratio = newZoom / zoom;
    panX = cx - (cx - panX) * ratio;
    panY = cy - (cy - panY) * ratio;
    zoom = newZoom;
    applyTransform();
  };

  zoomInBtn.addEventListener('click', () => {
    const cx = window.innerWidth / 2;
    const cy = window.innerHeight / 2;
    zoomAt(zoom + ZOOM_STEP, cx, cy);
  });

  zoomOutBtn.addEventListener('click', () => {
    const cx = window.innerWidth / 2;
    const cy = window.innerHeight / 2;
    zoomAt(zoom - ZOOM_STEP, cx, cy);
  });

  zoomResetBtn.addEventListener('click', () => fitToViewport());

  // Double-click to fit
  overlay.addEventListener('dblclick', () => {
    fitToViewport();
  });

  // Ctrl+wheel / pinch zoom at cursor
  overlay.addEventListener('wheel', (e) => {
    e.preventDefault();
    if (e.deltaY === 0) return;
    zoomAt(zoom + (e.deltaY < 0 ? ZOOM_STEP : -ZOOM_STEP), e.clientX, e.clientY);
  }, { passive: false });

  // ── Cleanup ──
  const cleanup = () => {
    overlay.remove();
    window.removeEventListener('mousemove', onMouseMove);
    window.removeEventListener('mouseup', onMouseUp);
    document.removeEventListener('keydown', onKey);
    if (activeViewerCleanup === cleanup) activeViewerCleanup = null;
  };

  // Close on backdrop click (only when not dragging)
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay && !didDrag) cleanup();
    didDrag = false;
  });

  // Close on Escape
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') cleanup();
  };
  document.addEventListener('keydown', onKey);

  activeViewerCleanup = cleanup;
  document.body.appendChild(overlay);

  // Initial fit
  requestAnimationFrame(() => fitToViewport());
}


/**
 * Derive an export filename base for a diagram slot: prefer the chart
 * `title:` line (sanitized to filesystem-safe characters), falling back to a
 * kind-appropriate name (mermaid/chart) on parse failure.
 */
function diagramSourceName(slot: HTMLElement): string {
  const kind = slot.getAttribute('data-diagram-kind');
  if (kind === 'paint') {
    // Paint sources are JSON — chart's title extractor must not see them.
    try {
      const { spec } = parsePaintSource(diagramRawOf(slot));
      const title = (spec.title ?? '').trim();
      if (title) return title.replace(/[\\/:*?"<>|]+/g, '-').replace(/\s+/g, ' ').slice(0, 60) || 'paint';
    } catch {
      /* unparseable — keep the default name */
    }
    return 'paint';
  }
  const fallback = kind === 'mermaid' ? 'mermaid' : kind === 'svg' ? 'svg' : 'chart';
  let base = fallback;
  try {
    const title = parseChartSource(diagramRawOf(slot)).title.trim();
    if (title) {
      base = title.replace(/[\\/:*?"<>|]+/g, '-').replace(/\s+/g, ' ').slice(0, 60) || fallback;
    }
  } catch {
    /* non-chart source (e.g. mermaid) — keep the default name */
  }
  return base;
}

/**
 * Serialize a rendered diagram SVG into a self-contained document: xmlns added
 * if missing. Chart SVGs (echarts) and mermaid carry their colors inline, so
 * no extra <style> injection is needed. Supports chart, mermaid, and SVG slots.
 */
function serializeDiagramSvg(slot: HTMLElement): { svg: string; nameBase: string } | null {
  // PNG 导出只吃 SVG 根；paint 走 live canvas 光栅化（exportDiagramPng 特判），
  // 不在管线选择器里——其余 kind 从注册表派生，加新图形式自动跟上。
  const selector = (Object.keys(KIND_PIPELINE) as DiagramKind[])
    .filter((k) => k !== 'paint')
    .map((k) => `.${k}-target svg`)
    .join(', ');
  const svg = slot.querySelector<SVGSVGElement>(selector);
  if (!svg) return null;
  const clone = svg.cloneNode(true) as SVGSVGElement;
  if (!clone.getAttribute('xmlns')) clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  return { svg: new XMLSerializer().serializeToString(clone), nameBase: diagramSourceName(slot) };
}

/**
 * Rasterize a self-contained SVG document to a PNG blob at `scale`× its
 * size, painted over the current theme's card background so the result is
 * readable anywhere (transparent would expose the theme-colored text).
 * Sizing prefers the source SVG's viewBox (mermaid emits width="100%" on the
 * root, which can make img.naturalWidth resolve to 0 in the image context);
 * natural size is the fallback. Returns null when rasterization fails.
 */
function svgToPngBlob(svgText: string, scale = 2): Promise<Blob | null> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(new Blob([svgText], { type: 'image/svg+xml;charset=utf-8' }));
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      // Size from the SVG's own viewBox when present (mermaid emits width="100%"
      // on the root, which can make img.naturalWidth resolve to 0 in the image
      // context); the decoded natural size is the fallback.
      const vb = svgText.match(/viewBox=["']?\s*[\d.-]+\s+[\d.-]+\s+([\d.]+)\s+([\d.]+)/i);
      const w = vb ? Number(vb[1]) : img.naturalWidth;
      const h = vb ? Number(vb[2]) : img.naturalHeight;
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(w * scale));
      canvas.height = Math.max(1, Math.round(h * scale));
      const ctx = canvas.getContext('2d');
      if (!ctx) { resolve(null); return; }
      ctx.fillStyle = getComputedStyle(document.documentElement)
        .getPropertyValue('--bg-card').trim() || (isDark() ? '#1f2430' : '#ffffff');
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      // toBlob can silently never invoke its callback (engine quirk, memory
      // pressure) — a safety timer guarantees the caller's error path runs.
      let settled = false;
      const settle = (blob: Blob | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(blob);
      };
      const timer = setTimeout(() => settle(null), 5000);
      canvas.toBlob((blob) => settle(blob), 'image/png');
    };
    img.onerror = () => { URL.revokeObjectURL(url); resolve(null); };
    img.src = url;
  });
}

/**
 * Save an image blob through the native save dialog (Tauri) or browser
 * download (File System Access / anchor fallback). The Tauri path base64-encodes
 * the bytes for the save_file_binary IPC command (save_file is text-only).
 */
async function saveImageFile(blob: Blob, filename: string, mime: string): Promise<string | null> {
  const ext = mime === 'image/png' ? 'png' : 'svg';
  if (isTauriRuntime()) {
    const { save } = await import('@tauri-apps/plugin-dialog');
    const path = await save({ defaultPath: filename, filters: [{ name: 'Image', extensions: [ext] }] });
    if (!path) return null; // cancelled
    const dataUrl: string = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error ?? new Error('FileReader failed'));
      reader.readAsDataURL(blob);
    });
    const core = await loadTauriCore();
    if (!core) throw new Error('Tauri core unavailable');
    await core.invoke('save_file_binary', { path, dataBase64: dataUrl.slice(dataUrl.indexOf(',') + 1) });
    return path;
  }

  // Browser dev mode: File System Access API (Chrome/Edge).
  const w = window as unknown as {
    showSaveFilePicker?: (opts: {
      suggestedName?: string;
      types?: Array<{ description: string; accept: Record<string, string[]> }>;
    }) => Promise<{
      createWritable(): Promise<{ write(d: Blob): Promise<void>; close(): Promise<void> }>;
    }>;
  };
  if (typeof w.showSaveFilePicker === 'function') {
    try {
      const handle = await w.showSaveFilePicker({
        suggestedName: filename,
        types: [{ description: 'Image', accept: { [mime]: [`.${ext}`] } }],
      });
      const writable = await handle.createWritable();
      await writable.write(blob);
      await writable.close();
      return filename;
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return null; // cancelled
      // Any other failure — fall through to the download fallback.
    }
  }

  // Last-resort download (works everywhere).
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
  return null;
}

/**
 * Rasterize the rendered diagram (svg / chart / mermaid / puml) and export it
 * as a PNG image (2× scale for crisp output on HiDPI displays).
 *
 * Known limitation: mermaid sequence/class diagrams render some labels inside
 * <foreignObject>, which browsers refuse to paint when an SVG is loaded as an
 * <img> — those labels drop out of the PNG.
 */
async function exportDiagramPng(slot: HTMLElement): Promise<void> {
  // Paint slots have no SVG root to serialize — the live canvas rasterizes
  // directly (2×, over the spec background or the theme card color).
  if (slot.getAttribute('data-diagram-kind') === 'paint') {
    try {
      const { spec } = parsePaintSource(diagramRawOf(slot));
      let cardBg: string | null = null;
      if (!spec.background && typeof getComputedStyle === 'function') {
        cardBg = getComputedStyle(slot).getPropertyValue('--bg-card').trim() || null;
      }
      // undefined = "draw spec.background" (drawScene's own logic, gradients
      // included); null would mean force-transparent — exactly wrong when the
      // spec HAS a background (dark art on a white viewer would vanish).
      const blob = await renderPaintToBlob(spec, spec.background ? undefined : cardBg, 2);
      if (!blob) {
        showToast(t('diagram.downloadError'));
        return;
      }
      const savedTo = await saveImageFile(blob, `${diagramSourceName(slot)}.png`, 'image/png');
      if (savedTo) showToast(`${t('codeBlock.savedTo')} ${savedTo}`);
    } catch {
      showToast(t('diagram.downloadError'));
    }
    return;
  }
  const out = serializeDiagramSvg(slot);
  if (!out) {
    showToast(t('diagram.downloadError'));
    return;
  }
  try {
    const blob = await svgToPngBlob(out.svg, 2);
    if (!blob) {
      showToast(t('diagram.downloadError'));
      return;
    }
    const savedTo = await saveImageFile(blob, `${out.nameBase}.png`, 'image/png');
    if (savedTo) showToast(`${t('codeBlock.savedTo')} ${savedTo}`);
  } catch {
    showToast(t('diagram.downloadError'));
  }
}

// ── Code block actions (copy + save) ──

// hljs language token → default file extension for the save button. hljs emits
// its CANONICAL names in code classes (language-typescript, language-python,
// …) — short aliases (ts/py/…) are kept for robustness.
const EXT_BY_LANG: Record<string, string> = {
  // canonical hljs names
  typescript: 'ts', tsx: 'tsx', javascript: 'js', jsx: 'jsx',
  python: 'py', rust: 'rs', go: 'go', golang: 'go',
  java: 'java', kotlin: 'kt', scala: 'scala', swift: 'swift',
  c: 'c', cpp: 'cpp', cplusplus: 'cpp', cc: 'cpp', csharp: 'cs',
  css: 'css', scss: 'scss', sass: 'scss', less: 'less',
  html: 'html', htm: 'html', xml: 'xml', svg: 'svg',
  json: 'json', jsonc: 'json',
  sql: 'sql',
  yaml: 'yml', toml: 'toml', ini: 'ini',
  markdown: 'md',
  bash: 'sh', shell: 'sh', zsh: 'sh', console: 'sh',
  powershell: 'ps1',
  ruby: 'rb', php: 'php', lua: 'lua', perl: 'pl',
  makefile: 'mk', dockerfile: '',
  diff: 'diff', patch: 'patch', text: 'txt', plaintext: 'txt', csv: 'csv',
  graphql: 'graphql', svelte: 'svelte', vue: 'vue', nginx: 'conf', apache: 'conf',
  // short aliases
  ts: 'ts', js: 'js', mjs: 'js', cjs: 'js', py: 'py', rs: 'rs',
  yml: 'yml', md: 'md', sh: 'sh', cs: 'cs', rb: 'rb',
};

function extForLang(lang: string): string {
  if (!lang) return 'txt';
  return EXT_BY_LANG[lang] ?? 'txt';
}

function codeLangOf(pre: HTMLElement): string {
  const cls = pre.querySelector('code')?.className ?? '';
  const m = cls.match(/(?:^|\s)language-([\w-]+)/);
  return (m?.[1] ?? '').toLowerCase();
}

/**
 * Derive a sensible default filename for the save dialog. An explicit
 * `// file: name.ts` / `# filename: x.py` / `<!-- file: a.html -->` comment
 * wins; otherwise a language-appropriate name (`code.ts`, `script.sh` for
 * shebangs, `Dockerfile`/`Makefile` for those languages).
 */
export function suggestFilename(text: string, lang: string): string {
  const hint = text.match(
    /(?:^|\n)\s*(?:\/\/|#|--|;|<!--|\/\*)\s*(?:file|filename)\s*[:=]\s*([\w.\-]+\.[\w]+)/i,
  );
  if (hint) {
    const name = hint[1].split('/').pop()!.split('\\').pop()!;
    return name;
  }
  if (lang === 'dockerfile') return 'Dockerfile';
  if (lang === 'makefile') return 'Makefile';
  if (text.trimStart().startsWith('#!')) return 'script.sh';
  return `code.${extForLang(lang)}`;
}

/**
 * Save a code block to disk. In Tauri: native save dialog (plugin-dialog) +
 * the dedicated `save_file` invoke (absolute, user-chosen path). In browser
 * dev: the File System Access API when available, else a download anchor.
 * Returns the path saved to, or null when the user cancelled the dialog.
 */
async function saveCodeBlock(text: string, filename: string, lang: string): Promise<string | null> {
  if (isTauriRuntime()) {
    const { save } = await import('@tauri-apps/plugin-dialog');
    const ext = extForLang(lang);
    // Omit the filter entirely when there's no extension (e.g. Dockerfile) —
    // a filter with an empty extensions array can misbehave on native dialogs.
    const filters = ext ? [{ name: 'Code', extensions: [ext] }] : undefined;
    const path = await save({ defaultPath: filename, filters });
    if (!path) return null; // cancelled
    const core = await loadTauriCore();
    if (!core) throw new Error('Tauri core unavailable');
    await core.invoke('save_file', { path, content: text });
    return path;
  }

  // Browser dev mode: File System Access API (Chrome/Edge).
  const w = window as unknown as {
    showSaveFilePicker?: (opts: {
      suggestedName?: string;
      types?: Array<{ description: string; accept: Record<string, string[]> }>;
    }) => Promise<{
      createWritable(): Promise<{ write(d: string): Promise<void>; close(): Promise<void> }>;
    }>;
  };
  if (typeof w.showSaveFilePicker === 'function') {
    try {
      const handle = await w.showSaveFilePicker({
        suggestedName: filename,
        types: [{ description: 'Code', accept: { 'text/plain': ['.txt', `.${extForLang(lang)}`] } }],
      });
      const writable = await handle.createWritable();
      await writable.write(text);
      await writable.close();
      return filename;
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return null; // cancelled
      // Any other failure — fall through to the download fallback.
    }
  }

  // Last-resort download (works everywhere).
  const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
  return null;
}

function addCodeBlockActions(container: HTMLElement): void {
  const pres = container.querySelectorAll<HTMLElement>('pre');
  for (const pre of Array.from(pres)) {
    // Skip diagram/chart source pres — they have their own slot lifecycle
    // (mermaid/svg/chart); the rendered diagram is what the user interacts with.
    if (pre.classList.contains('mermaid-source')) continue;
    if (pre.classList.contains('svg-source')) continue;
    if (pre.classList.contains('chart-source')) continue;
    if (pre.classList.contains('diagram-source')) continue;
    if (pre.querySelector('.code-copy-btn')) continue;

    const code = pre.querySelector('code');
    const copyIcon = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
    const saveIcon = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/><polyline points="7 3 7 8 15 8"/></svg>';
    const checkIcon = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="20 6 9 17 4 12"/></svg>';

    // Copy button (existing behavior).
    const copyBtn = document.createElement('button');
    copyBtn.className = 'code-copy-btn';
    copyBtn.innerHTML = copyIcon;
    copyBtn.title = t('codeBlock.copy');
    copyBtn.addEventListener('click', async () => {
      const text = code?.textContent ?? pre.textContent ?? '';
      try {
        await navigator.clipboard.writeText(text);
        copyBtn.innerHTML = checkIcon;
        copyBtn.title = t('codeBlock.copied');
        copyBtn.classList.add('copied');
        setTimeout(() => {
          copyBtn.innerHTML = copyIcon;
          copyBtn.title = t('codeBlock.copy');
          copyBtn.classList.remove('copied');
        }, 1800);
      } catch {
        copyBtn.title = t('codeBlock.copyError');
        setTimeout(() => {
          copyBtn.innerHTML = copyIcon;
          copyBtn.title = t('codeBlock.copy');
        }, 1200);
      }
    });
    pre.appendChild(copyBtn);

    // Save button (new): pick a directory/location and write the code block.
    const saveBtn = document.createElement('button');
    saveBtn.className = 'code-save-btn';
    saveBtn.innerHTML = saveIcon;
    saveBtn.title = t('codeBlock.save');
    saveBtn.addEventListener('click', async () => {
      const text = code?.textContent ?? pre.textContent ?? '';
      const lang = codeLangOf(pre);
      const filename = suggestFilename(text, lang);
      try {
        const savedTo = await saveCodeBlock(text, filename, lang);
        if (!savedTo) return; // dialog cancelled — leave the button as-is
        saveBtn.innerHTML = checkIcon;
        saveBtn.title = t('codeBlock.saved');
        saveBtn.classList.add('saved');
        setTimeout(() => {
          saveBtn.innerHTML = saveIcon;
          saveBtn.title = t('codeBlock.save');
          saveBtn.classList.remove('saved');
        }, 1800);
        showToast(`${t('codeBlock.savedTo')} ${savedTo}`);
      } catch {
        saveBtn.title = t('codeBlock.saveError');
        setTimeout(() => {
          saveBtn.innerHTML = saveIcon;
          saveBtn.title = t('codeBlock.save');
        }, 1500);
      }
    });
    pre.appendChild(saveBtn);
  }
}
