// src/ui/__tests__/markdown.test.ts
// Covers pure-logic helpers from the markdown renderer that don't need a DOM:
//  • suggestFilename — default name for the code-block save dialog
//  • highlightExt   — the `==text==` → <mark> inline highlight extension
//    (marked parses headlessly; no document/window required)

import { afterAll, afterEach, beforeAll, beforeEach, describe, it, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { Marked } from 'marked';
import { classifyChartFailure, suggestFilename, highlightExt, mathExtInline, mathExtBlock, ensureKatex, renderer, parseChartSource, parseChartSourceWithMeta, groupAdjacentSvgSlots, splitTopLevelSvgSources, diagramSlot, diffLines, streamRenderThrottleMs, normalizeMapFence, recordFormValidation, takeFormValidationFeedback, partitionHljsBudget, type DiagramKind } from '../markdown';

// ```map blocks render as a dedicated leaflet slot (not a plain code block).
describe('map code blocks', () => {
  it('renders a ```map block as a .map-slot', () => {
    const html = renderer.code({ text: '{"markers":[{"lat":1,"lng":2}]}', lang: 'map', type: 'code', raw: '{"markers":[{"lat":1,"lng":2}]}' } as never);
    expect(html).toContain('class="map-slot"');
    expect(html).toContain('map-canvas');
    expect(html).toContain('class="map-refresh"');
    expect(html).toContain('刷新地图');
    expect(html).not.toContain('<pre><code');
  });

  it('keeps basemap failures invisible: silent retry under the loading spinner', () => {
    const src = readFileSync(new URL('../markdown.ts', import.meta.url), 'utf8');
    const css = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
    // The manual refresh action survives (user-initiated, always available).
    expect(src).toContain("leafletMapMod?.clearMapTileMemoryCache()");
    expect(src).toContain("refresh?.addEventListener('click', () => retryMapSlot(slot))");
    // STABLE GEOMETRY + FULLY HIDDEN while loading: the canvas box keeps its
    // height (no layout thrash) but is visibility:hidden — a translucent
    // canvas made every retry read as the map visibly repainting.
    expect(css).toContain('.bubble .map-slot[data-map-state="loading"] .map-canvas-wrap {\n  height: 480px;\n  visibility: hidden;');
    expect(css).toContain('animation: mapLoadingFade 1.8s ease-in-out infinite;');
    expect(css).toContain('.map-slot[data-map-state="preview"] .map-canvas-wrap');
    // Tile failures are INVISIBLE and never rebuild the map: the retry loop
    // reloads ONLY the tile layer of the live instance (reloadMapTiles — no
    // dispose, no renderMapInto re-run), self-chains until a real 'ready'
    // lifts the spinner, and is capped so a dead network can't churn forever.
    expect(src).toContain('scheduleSilentMapRetry(slot, version)');
    expect(src).toContain('cancelSilentMapRetry(slot)');
    expect(src).toContain('reloadMapTiles');
    expect(src).toContain('MAX_SILENT_MAP_RETRIES');
    expect(src).toContain('function preserveLiveMapSlots');
    // The retired strategies stay gone.
    expect(src).not.toContain('map.tileFallback');
    expect(src).not.toContain('map.tileLoadFailed');
  });

  it('treats an un-tagged JSON block as a plain code block', () => {
    const html = renderer.code({ text: '{"a":1}', lang: 'json', type: 'code', raw: '{"a":1}' } as never);
    expect(html).toContain('<pre><code');
    expect(html).not.toContain('map-slot');
  });
});

// ```html blocks render as the W4-3 escape-hatch slot: a standalone-form card
// (map-slot precedent) that hydrates into a sandboxed asset:// iframe, with
// the fenced source kept viewable and a degrade path when persistence fails.
describe('html escape-hatch card (W4-3)', () => {
  it('renders a ```html block as an .html-slot with source view, not a code block', () => {
    const html = renderer.code({ text: '<h1>hi</h1>', lang: 'html', type: 'code', raw: '<h1>hi</h1>' } as never);
    expect(html).toContain('class="html-slot"');
    expect(html).toContain('data-html-state="loading"');
    expect(html).toContain('class="html-frame-wrap"');
    expect(html).toContain('class="html-source-toggle"');
    expect(html).toContain('class="html-source"');
    expect(html).toContain('data-html-raw');
    expect(html).not.toContain('<pre><code');
  });

  it('keeps the degrade path honest: persist failure surfaces, basename stays hash-stable', () => {
    const src = readFileSync(new URL('../markdown.ts', import.meta.url), 'utf8');
    // iframe hygiene: sandbox WITHOUT allow-same-origin (opaque origin — the
    // card never reaches host DOM/storage), loaded via the same asset://
    // conversion the GeneratedImage <img> uses.
    expect(src).toContain(`frame.setAttribute('sandbox', 'allow-scripts')`);
    expect(src).toContain('frame.src = assetUrlFor(String(path))');
    // Persist failure degrades to the source view with a visible message,
    // never silent and never a dead spinner.
    expect(src).toContain(`setHtmlState(slot, 'error', t('htmlCard.failed'))`);
    // Basename is pure FNV-1a hash: same source re-render overwrites the same
    // file instead of piling up timestamped copies (comment/impl 同源判例).
    expect(src).toContain('`card-${Math.abs(hashString(source)).toString(36)}.html`');
    expect(src).not.toContain('card-${Date.now()}');
    // Hydrated slots survive the streaming innerHTML swap (map 同款 preserve).
    expect(src).toContain('function preserveLiveHtmlSlots');
    expect(src).toContain('adoptPreservedHtmlSlots');
  });

  it('ships the presentation layer: state gating, styled toggle, source reveal', () => {
    // 2026-11-09 真机判例：特性上线时只有 TS 管线、呈现层零条 CSS——转圈
    // 永挂（无 ready 隐藏规则）、按钮裸原生样式、源码切换只翻文案。这里把
    // 呈现层契约钉死，样式缺失回归直接红。
    const css = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
    const src = readFileSync(new URL('../markdown.ts', import.meta.url), 'utf8');
    // 状态门控：非 loading 态转圈必须藏（此前无规则，成功也永挂）。
    expect(css).toContain('.bubble .html-slot .map-loading { display: none; }');
    expect(css).toContain('.bubble .html-slot[data-html-state="loading"] .map-loading {');
    // 卡体几何：480px 卡内滚动；loading 预留高度不跳版（STABLE GEOMETRY）。
    expect(css).toContain('.bubble .html-slot .html-frame-wrap {\n  height: 480px;\n}');
    expect(css).toContain('.bubble .html-slot[data-html-state="loading"] .html-frame-wrap {\n  visibility: hidden;\n}');
    // 错误态：错误行显、空卡体藏。
    expect(css).toContain('.bubble .html-slot[data-html-state="error"] .html-error { display: block; }');
    expect(css).toContain('.bubble .html-slot[data-html-state="error"] .html-frame-wrap { display: none; }');
    // 源码切换：默认藏、.show-source 显——按钮翻类必须有 CSS 响应它。
    expect(css).toContain('.bubble .html-slot .html-source {');
    expect(css).toContain('.bubble .html-slot.show-source .html-source { display: block; }');
    // 按钮并入工具条按钮组（裸原生按钮判例）。
    expect(css).toContain('.html-source-toggle {');
    expect(css).toContain('.html-source-toggle:hover');
    // 静默空白兜底：load 超时转 error，不再无限转圈、不再无声空白。
    expect(src).toContain('asset 加载超时');
  });

  it('treats other languages as plain code blocks (html tag not over-eager)', () => {
    const html = renderer.code({ text: 'const a = 1;', lang: 'javascript', type: 'code', raw: 'x' } as never);
    expect(html).toContain('<pre><code');
    expect(html).not.toContain('html-slot');
  });
});

// `:::map … :::` container form (some clients / Windows emit this instead of a
// ```map fenced block) must render as a map slot, identical to the fenced form.
describe(':::map container fence compatibility', () => {
  const mapMd = (body: string): string =>
    new Marked({ gfm: true, breaks: true, renderer }).parse(normalizeMapFence(body)) as string;

  it('rewrites a closed :::map container into a ```map fenced block', () => {
    const src = ':::map\n{"markers":[{"lat":1,"lng":2}]}\n:::';
    expect(normalizeMapFence(src)).toBe('```map\n{"markers":[{"lat":1,"lng":2}]}\n```');
  });

  it('renders a :::map container as a .map-slot (same as ```map)', () => {
    const html = mapMd(':::map\n{"markers":[{"lat":1,"lng":2}]}\n:::');
    expect(html).toContain('class="map-slot"');
    expect(html).toContain('map-canvas');
    expect(html).toContain('class="map-refresh"');
    expect(html).not.toContain('<pre><code');
  });

  it('also handles :::leaflet and a trailing label on the opening fence', () => {
    const html = mapMd(':::leaflet Route\n{"route":[[1,2],[3,4]]}\n:::');
    expect(html).toContain('class="map-slot"');
    expect(html).toContain('map-canvas');
  });

  it('leaves an unclosed :::map fragment untouched until the closing ::: arrives', () => {
    const partial = ':::map\n{"markers":[{"lat":1,"lng":2}]}';
    expect(normalizeMapFence(partial)).toBe(partial);
    // A non-map container (e.g. :::note) is not rewritten.
    expect(normalizeMapFence(':::note\nhi\n:::')).toBe(':::note\nhi\n:::');
  });
});
import { buildChartOption } from '../echartsChart';

// ── ==text== highlight extension ──

describe('streaming render scheduling', () => {
  it('backs off only the preview cadence as text and render cost grow', () => {
    expect(streamRenderThrottleMs(1000)).toBe(100);
    expect(streamRenderThrottleMs(24_000)).toBe(160);
    expect(streamRenderThrottleMs(80_000)).toBe(220);
    expect(streamRenderThrottleMs(1000, 18)).toBe(160);
  });

  it('成本感知退避：上一拍实测成本直接抬高节流窗口（活锁刀 D，2026-11-13）', () => {
    // 旧实现 min(220, …) 把自适应封死：单拍 500ms 时下一拍仍 220ms 就跑，
    // 占空比 >70% 饱和主线程 → 点击/输入/拖窗全饿死。成本必须参与。
    expect(streamRenderThrottleMs(80_000, 500)).toBe(500);
    expect(streamRenderThrottleMs(1000, 300)).toBe(300);
    // 极端摆尾封顶 1s。
    expect(streamRenderThrottleMs(80_000, 5000)).toBe(1000);
    // 零成本/低成本不回退旧语义。
    expect(streamRenderThrottleMs(1000, 0)).toBe(100);
    expect(streamRenderThrottleMs(1000, 18)).toBe(160);
  });
});

describe('highlightExt (==text== → <mark>)', () => {
  const md = new Marked({ gfm: true, breaks: true });
  md.use({ extensions: [highlightExt] });

  it('wraps ==text== in <mark>', () => {
    const html = md.parse('这是 ==重要提示== 内容') as string;
    expect(html).toContain('<mark>重要提示</mark>');
  });

  it('renders the surrounding prose untouched', () => {
    const html = md.parse('前 ==高亮== 后') as string;
    expect(html).toContain('前 ');
    expect(html).toContain(' 后');
  });

  it('leaves comparisons and code-like text literal (no false positives)', () => {
    expect(md.parse('a == b') as string).not.toContain('<mark>');
    expect(md.parse('x === y') as string).not.toContain('<mark>');
    expect(md.parse('if (a==b) return;') as string).not.toContain('<mark>');
    expect(md.parse('`==inline==`') as string).not.toContain('<mark>');
  });

  it('rejects empty / whitespace-led content', () => {
    expect(md.parse('== ==') as string).not.toContain('<mark>');
    expect(md.parse('== spaced ==') as string).not.toContain('<mark>');
  });

  it('escapes the highlighted content', () => {
    const html = md.parse('==<b>x</b>==') as string;
    expect(html).toContain('&lt;b&gt;x&lt;/b&gt;');
    expect(html).not.toContain('<b>x</b>');
  });
});

// ── LaTeX math (KaTeX): $…$ inline, $$…$$ / \[…\] block, ```math fences ──
describe('mathExt ($…$ / $$…$$ → KaTeX)', () => {
  const mdm = new Marked({ gfm: true, breaks: true });
  mdm.use({ extensions: [mathExtInline, mathExtBlock] });

  // C1（2026-11-13 性能审计）：katex 改成按需加载，直连扩展的测试也要先把它
  // 拉起来（真实链路由 renderMarkdownInner 在 parse 前 await）。
  beforeAll(async () => { await ensureKatex(); });
  afterAll(() => { /* 模块级缓存留着，后续用例不必重拉 */ });

  it('katex stays off the cold-start path: dynamic import behind a $ guard', () => {
    const src = readFileSync(new URL('../markdown.ts', import.meta.url), 'utf8');
    // 一个静态 import 就会把 512KB 重新拉回首屏，这是懒加载的全部意义所在。
    expect(src).not.toMatch(/^\s*import\s+\w+\s+from\s+'katex'/m);
    // 静态的 CSS import 同样致命：它给入口 chunk 留一条到 katex chunk 的副作用边，
    // Vite 会给那个 chunk 挂 modulepreload（实测 index.html 预加载过 524KB）。
    expect(src).not.toMatch(/^\s*import\s+'katex\//m);
    expect(src.split("import('katex')").length - 1).toBe(1);
    expect(src).toContain("import('katex/dist/katex.min.css')");
    // 唯一的加载点必须被入口的公式闸拦住：普通文本（无 $ / \[）不得触发加载。
    // 2026-11-16 bug2 二刀：加载失败只让公式保持源码（阶段隔离），闸门形状
    // 因此从单行 await 变成 if { try { await } }——闸本身不变。
    expect(src).toContain('if (mayContainMath(stripped)) {');
    expect(src).toContain('await ensureKatex();');
    expect(src).toContain("return text.includes('$') || text.includes('\\\\[');");
  });

  it('renders inline $…$ as a KaTeX span', () => {
    const html = mdm.parse('能量 $E=mc^2$ 与动量') as string;
    expect(html).toContain('class="katex"');
    expect(html).toContain('与动量');
  });

  it('renders $$…$$ as a display block', () => {
    const html = mdm.parse('$$\n\\int_0^1 x^2\\,dx = \\frac{1}{3}\n$$') as string;
    expect(html).toContain('katex-display');
    expect(html).toContain('class="katex"');
  });

  it('renders \\[…\\] as a display block', () => {
    const html = mdm.parse('\\[\na^2+b^2=c^2\n\\]') as string;
    expect(html).toContain('katex-display');
  });

  it('keeps prices literal (space/price guards)', () => {
    expect(mdm.parse('价格 $100, plus tax $5 end') as string).not.toContain('katex');
    expect(mdm.parse('$100和$3 什么关系') as string).not.toContain('katex');
    // closing $ followed by a digit stays literal too
    expect(mdm.parse('成本 $50和$30 一共') as string).not.toContain('katex');
  });

  it('leaves code spans and unfenced text untouched', () => {
    expect(mdm.parse('code 里 `$x$` 不渲染') as string).not.toContain('katex');
  });

  it('keeps CJK-only content literal (prose, not TeX)', () => {
    const html = mdm.parse('$这是一段中文$') as string;
    expect(html).not.toContain('katex');
    expect(html).toContain('这是一段中文');
  });

  it('renders ```math fences as display formulas (not code blocks)', () => {
    const html = renderer.code({ text: 'a^2+b^2=c^2', lang: 'math', type: 'code', raw: 'a^2+b^2=c^2' } as never);
    expect(html).toContain('katex-display');
    expect(html).not.toContain('<pre>');
  });

  it('renders ```latex / ```tex fences the same way', () => {
    for (const lang of ['latex', 'tex']) {
      const html = renderer.code({ text: 'e^{i\\pi}+1=0', lang, type: 'code', raw: 'x' } as never);
      expect(html).toContain('katex-display');
    }
  });
});

describe('renderer.image (inline markdown images → double-clickable wrapper)', () => {
  const md = new Marked({ gfm: true, breaks: true, renderer });

  it('wraps an https image in .md-img-wrap with the .md-img class', () => {
    const html = md.parse('![alt text](https://example.com/pic.svg)') as string;
    expect(html).toContain('<span class="md-img-wrap" data-viewer="img">');
    expect(html).toContain('<img class="md-img" src="https://example.com/pic.svg" alt="alt text"');
  });

  it('keeps data: (SVG/PNG) images wrappable', () => {
    const html = md.parse('![svg](data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=)') as string;
    expect(html).toContain('class="md-img-wrap"');
    expect(html).toContain('src="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="');
  });

  it('maps .lot / .lottie markdown images to a Lottie host by default; PURE_RICH_PRESENTATION=0 falls back to a file link', () => {
    const prev = process.env.PURE_RICH_PRESENTATION;
    try {
      process.env.PURE_RICH_PRESENTATION = '0';
      const core = md.parse('![anim](/tmp/anim.lot)') as string;
      expect(core).toContain('md-file-link');
      expect(core).not.toContain('md-lottie');
      delete process.env.PURE_RICH_PRESENTATION;
      for (const href of ['/tmp/anim.lot', 'https://example.com/a.LOTTIE?x=1']) {
        const html = md.parse(`![anim](${href})`) as string;
        expect(html).toContain('md-lottie-wrap');
        expect(html).toContain('class="md-lottie"');
        expect(html).toContain(`data-lottie-src="${href}"`);
        expect(html).not.toContain('<img');
      }
    } finally {
      if (prev === undefined) delete process.env.PURE_RICH_PRESENTATION;
      else process.env.PURE_RICH_PRESENTATION = prev;
    }
  });

  it('keeps WebP on the native <img> path by default; PURE_RICH_PRESENTATION=0 uses a file link', () => {
    const prev = process.env.PURE_RICH_PRESENTATION;
    try {
      process.env.PURE_RICH_PRESENTATION = '0';
      const core = md.parse('![pic](/tmp/pic.webp)') as string;
      expect(core).toContain('md-file-link');
      expect(core).not.toContain('<img');
      delete process.env.PURE_RICH_PRESENTATION;
      const html = md.parse('![pic](/tmp/pic.webp)') as string;
      expect(html).toContain('<img class="md-img" src="/tmp/pic.webp"');
      expect(html).not.toContain('md-lottie');
    } finally {
      if (prev === undefined) delete process.env.PURE_RICH_PRESENTATION;
      else process.env.PURE_RICH_PRESENTATION = prev;
    }
  });

  it('keeps scheme-less relative / protocol-relative images (no regression)', () => {
    const rel = md.parse('![local](/img/arch.svg)') as string;
    expect(rel).toContain('class="md-img-wrap"');
    expect(rel).toContain('src="/img/arch.svg"');
    const protoRel = md.parse('![cdn](//cdn.example/pic.png)') as string;
    expect(protoRel).toContain('class="md-img-wrap"');
    expect(protoRel).toContain('src="//cdn.example/pic.png"');
  });

  it('renders the alt text for disallowed schemes (never an executable src)', () => {
    const html = md.parse('![bad](javascript:alert(1))') as string;
    expect(html).not.toContain('<img');
    expect(html).not.toContain('javascript:');
    expect(html).toContain('bad');
  });

  it('escapes src and alt attributes (no attribute breakout from model output)', () => {
    // Ampersands and angle brackets in a real image URL must be attribute-escaped.
    const html = md.parse('![a<b>](https://x.test/pic?a=1&b=2)') as string;
    expect(html).toContain('class="md-img-wrap"');
    expect(html).toContain('alt="a&lt;b&gt;"');
    expect(html).not.toContain('alt="a<b>"');
    expect(html).toContain('&amp;b=2');
  });
});

// 重渲染提速两件套:异步解码(async 解码不再卡主线程合成帧)+ 重渲染采纳
// (innerHTML 换血时已解码的图原节点搬回,不再重请求重解码闪一次)。
describe('inline image fast-path (async decode + repaint-free adoption)', () => {
  it('emits decoding="async" alongside lazy loading on the wrapped image', () => {
    const html = renderer.image({ href: 'https://example.com/pic.svg', text: 'alt' } as never);
    expect(html).toContain('loading="lazy"');
    expect(html).toContain('decoding="async"');
  });

  it('sanitizes decoding through the allowlist and wires wrap adoption (source anchor)', () => {
    const src = readFileSync(new URL('../markdown.ts', import.meta.url), 'utf8');
    // decoding 不在 DOMPurify 默认白名单,漏加会被剥掉、异步解码静默失效。
    expect(src).toContain("ADD_ATTR: ['target', 'loading', 'decoding']");
    // 采纳机制成对出现:preserve 在 sanitize 前收割、adopt 在 sanitize 后搬回。
    expect(src).toContain('function preserveLiveImageWraps');
    expect(src).toContain('function adoptPreservedImageWraps');
    expect(src).toContain('const preservedImages = preserveLiveImageWraps(container);');
    expect(src).toContain('adoptPreservedImageWraps(container, preservedImages);');
  });
});

describe('suggestFilename', () => {
  it('prefers an explicit file/filename comment hint', () => {
    expect(suggestFilename('// file: main.ts\nconst x = 1;', 'ts')).toBe('main.ts');
    expect(suggestFilename('# filename: script.py\nprint(1)', 'python')).toBe('script.py');
    expect(suggestFilename('<!-- file: index.html -->\n<p>hi</p>', 'html')).toBe('index.html');
    expect(suggestFilename('-- file: db.sql\nSELECT 1;', 'sql')).toBe('db.sql');
  });

  it('maps a shebang to script.sh', () => {
    expect(suggestFilename('#!/usr/bin/env bash\necho hi', 'bash')).toBe('script.sh');
  });

  it('uses the canonical Dockerfile / Makefile names', () => {
    expect(suggestFilename('FROM node:20', 'dockerfile')).toBe('Dockerfile');
    expect(suggestFilename('all:;@echo hi', 'makefile')).toBe('Makefile');
  });

  it('falls back to code.<ext> by language, or code.txt for unknown langs', () => {
    expect(suggestFilename('fn main() {}', 'rust')).toBe('code.rs');
    expect(suggestFilename('print("hi")', 'python')).toBe('code.py');
    expect(suggestFilename('const x = 1;', 'typescript')).toBe('code.ts');
    expect(suggestFilename('???', 'weirdlang')).toBe('code.txt');
  });
});

function fakeElement(classes: string[], parent?: FakeElement): FakeElement {
  const classSet = new Set(classes);
  const element: FakeElement = {
    className: '',
    children: [],
    parentElement: parent,
    classList: {
      contains: (name: string) => classSet.has(name),
      add: (name: string) => { classSet.add(name); },
    },
    appendChild(child: FakeElement) {
      const oldParent = child.parentElement;
      if (oldParent) {
        const oldIndex = oldParent.children.indexOf(child);
        if (oldIndex >= 0) oldParent.children.splice(oldIndex, 1);
      }
      child.parentElement = element;
      element.children.push(child);
      return child;
    },
    insertBefore(child: FakeElement, reference: FakeElement) {
      const index = element.children.indexOf(reference);
      if (index < 0) return child;
      child.parentElement = element;
      element.children.splice(index, 0, child);
      return child;
    },
  };
  return element;
}

type FakeElement = {
  className: string;
  children: FakeElement[];
  parentElement?: FakeElement;
  classList: {
    contains(name: string): boolean;
    add(name: string): void;
  };
  appendChild(child: FakeElement): FakeElement;
  insertBefore(child: FakeElement, reference: FakeElement): FakeElement;
};

describe('splitTopLevelSvgSources', () => {
  it('splits two root SVGs emitted inside one fenced block', () => {
    const sources = splitTopLevelSvgSources(`
      <svg viewBox="0 0 100 100"><rect width="100" height="100" /></svg>
      <svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="40" /></svg>
    `);
    expect(sources).toHaveLength(2);
    expect(sources[0]).toContain('<rect');
    expect(sources[1]).toContain('<circle');
  });

  it('does not split nested SVG elements inside one root', () => {
    const sources = splitTopLevelSvgSources(
      '<svg><svg x="10" y="10" width="20" height="20"><path d="M0 0" /></svg></svg>',
    );
    expect(sources).toHaveLength(1);
  });

  it('handles uppercase roots, self-closing roots, and quoted greater-than signs', () => {
    const sources = splitTopLevelSvgSources(
      `<SVG data-label=">" />\n<svg><text>literal &lt;svg&gt;</text></svg>`,
    );
    expect(sources).toHaveLength(2);
  });

  it('does not split when prose separates the roots, but allows comments', () => {
    expect(splitTopLevelSvgSources('<svg />\n说明\n<svg />')).toHaveLength(1);
    expect(splitTopLevelSvgSources('<svg />\n<!-- option 2 -->\n<svg />')).toHaveLength(2);
  });

  it('keeps incomplete source intact for the SVG repair path', () => {
    const source = '<svg><rect /></svg>\n<svg><circle />';
    expect(splitTopLevelSvgSources(source)).toEqual([source]);
  });

  it('makes two independent slots when marked receives one svg fence', () => {
    const md = new Marked({ gfm: true, breaks: true, renderer });
    const html = md.parse('```svg\n<svg><rect /></svg>\n<svg><circle /></svg>\n```') as string;
    expect((html.match(/class="diagram-slot svg-slot"/g) ?? [])).toHaveLength(2);
    expect(html).toContain('&lt;rect');
    expect(html).toContain('&lt;circle');
    expect(html).toContain('<div class="svg-gallery">');
    expect(html.indexOf('<div class="svg-gallery">')).toBeLessThan(html.indexOf('class="diagram-slot svg-slot"'));
  });
});

describe('multi-SVG placeholder layout', () => {
  it('keeps loading slots in the two-column gallery before rendering completes', () => {
    const css = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
    expect(css).toContain('.bubble .svg-gallery .svg-slot[data-state="loading"]');
    expect(css).toContain('width: 100%;');
    expect(css).toContain('min-width: 0;');
    expect(css).toContain('min-height: 0;');
    expect(css).toContain('aspect-ratio: 1;');
  });

  it('groups independent SVG slots during streaming before the final render pass', () => {
    const src = readFileSync(new URL('../markdown.ts', import.meta.url), 'utf8');
    // 刀 2 注册化：svg 流式构造住在 FENCE_ROUTES 条目里（build 闭包），流式
    // 与完成同一条 route。
    expect(src).toContain('build: (s) => svgSourcesHtml(splitTopLevelSvgSources(s))');
    expect(src).toContain('groupAdjacentSvgSlots(container);');
  });
});

describe('diagramSlot', () => {
  it('starts with a sun-ray spinner placeholder and keeps the raw source for recovery', () => {
    const html = diagramSlot('svg', '<svg><text>secret</text></svg>', '');
    expect(html).toContain('data-state="loading"');
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('data-view="preview"');
    expect(html).toContain('diagram-loading-visual');
    expect(html).toContain('loading-sun');
    expect(html).not.toContain('diagram-loading-ring');
    expect(html).not.toContain('diagram-loading-orbit');
    expect(html).toContain('diagram-loading-label');
    expect(html).toContain('secret');
  });

  it('renders a single icon-only download button and no view/source toggle', () => {
    const html = diagramSlot('svg', '<svg />', '<svg class="rendered" />');
    // The download action is icon-only: a download-arrow SVG inside the button,
    // with the label carried by title/aria-label (no visible text).
    expect(html).toContain('class="diagram-download-btn" title="下载图片" aria-label="下载图片"');
    expect(html).toContain('polyline points="7 10 12 15 17 10"');
    expect(html).not.toContain('>下载图片</button>');
    expect(html).toContain('class="diagram-preview svg-target"');
    // Source view is gone entirely: no toggle buttons, no format split.
    expect(html).not.toContain('data-diagram-view');
    expect(html).not.toContain('>查看源码</button>');
    expect(html).not.toContain('data-diagram-download');
  });

  it('keeps the full raw SVG source in the source block and data-raw for the viewer', () => {
    const raw = '<svg viewBox="0 0 10 10"><text>描述文字</text></svg>';
    const html = diagramSlot('svg', raw, '');
    // The source block escapes the markup but preserves every character.
    expect(html).toContain('&lt;svg viewBox="0 0 10 10"&gt;&lt;text&gt;描述文字&lt;/text&gt;&lt;/svg&gt;');
    // The data-raw attribute keeps the verbatim source for internal recovery.
    expect(html).toContain(`data-raw="${encodeURIComponent(raw)}"`);
  });

  it('gives every image kind the same single icon-only download button with no source toggle', () => {
    const samples: Array<[DiagramKind, string]> = [
      ['svg', '<svg />'],
      ['chart', 'type: bar\nA 1\nB 2'],
      ['mermaid', 'graph TD; A-->B'],
      ['puml', '@startuml\nA-->B\n@enduml'],
    ];
    for (const [kind, source] of samples) {
      const html = diagramSlot(kind, source, '');
      expect(html).toContain('class="diagram-download-btn"');
      expect(html).toContain('polyline points="7 10 12 15 17 10"');
      expect(html).not.toContain('>下载图片</button>');
      expect(html).not.toContain('data-diagram-view');
      expect(html).not.toContain('data-diagram-download');
    }
  });

  it('keeps the raw chart DSL in the hidden source block for parse recovery', () => {
    const html = diagramSlot('chart', 'type: bar\nA 1\nB 2', '');
    expect(html).toContain('class="diagram-source chart-source"');
    expect(html).toContain('A 1');
  });
});

describe('groupAdjacentSvgSlots', () => {
  it('places consecutive SVG slots in a spaced gallery and leaves separated slots alone', () => {
    const oldDocument = (globalThis as any).document;
    (globalThis as any).document = {
      createElement: () => fakeElement([]),
    };
    try {
      const root = fakeElement([]);
      const first = fakeElement(['svg-slot'], root);
      const separator = fakeElement(['paragraph'], root);
      const second = fakeElement(['svg-slot'], root);
      const third = fakeElement(['svg-slot'], root);
      root.children.push(first, separator, second, third);

      groupAdjacentSvgSlots(root as unknown as HTMLElement);

      expect(root.children).toHaveLength(3);
      expect(root.children[0]).toBe(first);
      expect(root.children[1]).toBe(separator);
      expect(root.children[2].className).toBe('svg-gallery');
      expect(root.children[2].children).toEqual([second, third]);
    } finally {
      if (oldDocument === undefined) delete (globalThis as any).document;
      else (globalThis as any).document = oldDocument;
    }
  });
});

// ── ```chart DSL parsing + SVG generation ──

describe('parseChartSource', () => {
  it('parses type/title/unit config and label-value rows', () => {
    const spec = parseChartSource(`type: bar
title: 月度销售额
unit: 万元
一月 120
二月 180
三月 90`);
    expect(spec.type).toBe('bar');
    expect(spec.title).toBe('月度销售额');
    expect(spec.unit).toBe('万元');
    expect(spec.data).toEqual([
      { label: '一月', value: 120 },
      { label: '二月', value: 180 },
      { label: '三月', value: 90 },
    ]);
  });

  it('accepts a bare type word and CSV/tab separators', () => {
    const spec = parseChartSource('line\nA, 1\nB\t2\nC:3');
    expect(spec.type).toBe('line');
    expect(spec.data.map(d => d.value)).toEqual([1, 2, 3]);
    expect(spec.data[0].label).toBe('A');
  });

  it('maps hbar / horizontal bar / pie shorthand', () => {
    expect(parseChartSource('hbar\nX 1').type).toBe('hbar');
    expect(parseChartSource('horizontal bar\nX 1').type).toBe('hbar');
    expect(parseChartSource('pie\nA 1\nB 2').type).toBe('pie');
  });

  it('accepts a JSON payload', () => {
    const spec = parseChartSource(JSON.stringify({
      type: 'pie',
      title: '占比',
      data: [['A', 30], ['B', 70]],
    }));
    expect(spec.type).toBe('pie');
    expect(spec.title).toBe('占比');
    expect(spec.data).toHaveLength(2);
  });

  it('accepts the series multi-series JSON form (bar/line)', () => {
    const spec = parseChartSource(JSON.stringify({
      type: 'bar',
      labels: ['周一', '周二'],
      series: [
        { name: '北京', data: [25, 26] },
        { name: '上海', data: [27, 28] },
      ],
    }));
    expect(spec.type).toBe('bar');
    expect(spec.series).toHaveLength(2);
    expect(spec.series![0].data.map((d) => d.value)).toEqual([25, 26]);
    expect(spec.series![1].data.map((d) => d.label)).toEqual(['周一', '周二']);
  });

  it('accepts an echarts-native option (xAxis.data + typed series, no top-level type)', () => {
    const spec = parseChartSource(JSON.stringify({
      xAxis: { type: 'category', data: ['一月', '二月', '三月'] },
      yAxis: {},
      series: [
        { type: 'bar', name: '销售额', data: [120, 180, 90] },
      ],
    }));
    expect(spec.type).toBe('bar');
    expect(spec.series).toHaveLength(1);
    expect(spec.series![0].name).toBe('销售额');
    expect(spec.series![0].data.map((d) => d.label)).toEqual(['一月', '二月', '三月']);
  });

  it('flattens a pie series-form payload into flat data', () => {
    const spec = parseChartSource(JSON.stringify({
      type: 'pie',
      series: [{ data: [['A', 30], ['B', 70]] }],
    }));
    expect(spec.type).toBe('pie');
    expect(spec.series).toBeUndefined();
    expect(spec.data).toEqual([{ label: 'A', value: 30 }, { label: 'B', value: 70 }]);
  });

  it('rescues prose-wrapped JSON through the repair path (retry now works)', () => {
    const spec = parseChartSourceWithMeta('这是你要的图表数据：\n{ "type": "pie", "data": [["A", 30], ["B", 70]] }');
    expect(spec.spec.type).toBe('pie');
    expect(spec.spec.data).toHaveLength(2);
    expect(spec.repaired).toBe(true);
  });

  it('repairs slightly-broken JSON payloads (unquoted keys + single quotes + trailing commas)', () => {
    const spec = parseChartSource(`{ type: 'pie', data: [['A', 30], ['B', 70],], }`);
    expect(spec.type).toBe('pie');
    expect(spec.data).toEqual([
      { label: 'A', value: 30 },
      { label: 'B', value: 70 },
    ]);
  });

  it('repairs a code-fenced JSON payload', () => {
    const spec = parseChartSource('```json\n{ type: \'line\', data: [{ label: \'A\', value: 1 }] }\n```');
    expect(spec.type).toBe('line');
    expect(spec.data).toEqual([{ label: 'A', value: 1 }]);
  });

  it('reports the repair flag through parseChartSourceWithMeta', () => {
    expect(parseChartSourceWithMeta('{ "type": "pie", "data": [["A", 1]], }')).toMatchObject({ repaired: true });
    expect(parseChartSourceWithMeta('line\nA 1\nB 2')).toMatchObject({ repaired: false });
  });

  it('exposes the repaired JSON source for the diff view', () => {
    // Trailing comma + unquoted key → repaired payload must be valid JSON.
    const { spec, repaired, repairedSource } = parseChartSourceWithMeta('{ type: \'pie\', data: [[\'A\', 1]], }');
    expect(repaired).toBe(true);
    expect(spec.type).toBe('pie');
    expect(repairedSource).toBeTruthy();
    expect(() => JSON.parse(repairedSource!)).not.toThrow();
    // A non-repaired parse carries no repaired source.
    expect(parseChartSourceWithMeta('line\nA 1').repairedSource).toBeUndefined();
  });

  it('skips malformed lines and throws with no data rows', () => {
    const spec = parseChartSource('title: t\nnote about something\n# comment\nX 5');
    expect(spec.data).toEqual([{ label: 'X', value: 5 }]);
    expect(() => parseChartSource('title: nothing here')).toThrow();
    expect(() => parseChartSource('')).toThrow();
  });

  it('accepts common weather rows with full-width punctuation and temperature units', () => {
    const spec = parseChartSource(`type：line\ntitle：未来一周天气趋势\nunit：℃\n周一：25℃\n周二：26°C\n周三 | 24度\n周四, 23`);
    expect(spec.type).toBe('line');
    expect(spec.title).toBe('未来一周天气趋势');
    expect(spec.unit).toBe('℃');
    expect(spec.data).toEqual([
      { label: '周一', value: 25 },
      { label: '周二', value: 26 },
      { label: '周三', value: 24 },
      { label: '周四', value: 23 },
    ]);
  });

  it('accepts Markdown table rows emitted by weather responses', () => {
    const spec = parseChartSource(`日期 | 平均气温\n--- | ---\n| 周五 | 22℃ |\n| 周六 | 21°C |`);
    expect(spec.data).toEqual([
      { label: '周五', value: 22 },
      { label: '周六', value: 21 },
    ]);
  });

  it('accepts JSON weather values that include units', () => {
    const spec = parseChartSource(JSON.stringify({
      type: 'line',
      data: [{ label: '周日', value: '20℃' }],
    }));
    expect(spec.data).toEqual([{ label: '周日', value: 20 }]);
  });

  it('rejects JSON with no numeric rows after filtering', () => {
    expect(() => parseChartSource(JSON.stringify({
      type: 'line',
      data: [{ label: '周日', value: '暂无数据' }],
    }))).toThrow('at least one data row');
  });

  it('keeps date labels intact in Markdown tables', () => {
    const spec = parseChartSource('| 2026-08-06 | 25℃ |\n| 2026-08-07 | 26℃ |');
    expect(spec.data).toEqual([
      { label: '2026-08-06', value: 25 },
      { label: '2026-08-07', value: 26 },
    ]);
  });

  it('chooses the temperature column instead of a later wind column', () => {
    const spec = parseChartSource(`日期 | 天气 | 平均气温 | 风力\n--- | --- | --- | ---\n周一 | 晴 | 25℃ | 3级\n周二 | 阴 | 23℃ | 2级`);
    expect(spec.data).toEqual([
      { label: '周一 / 晴', value: 25 },
      { label: '周二 / 阴', value: 23 },
    ]);
  });

  it('does not extract digits from invalid numeric text', () => {
    expect(() => parseChartSource('周一 暂无数据12')).toThrow('at least one data row');
  });

  it('parses a multi-series table (header + ≥2 numeric columns) into named series', () => {
    const spec = parseChartSource(`type: line\ntitle: 双城气温\nunit: ℃\n日期 北京 上海\n周一 25 27\n周二 26 28\n周三 24 26`);
    expect(spec.type).toBe('line');
    expect(spec.series).toHaveLength(2);
    expect(spec.series?.[0].name).toBe('北京');
    expect(spec.series?.[1].name).toBe('上海');
    expect(spec.series?.[0].data.map(d => d.value)).toEqual([25, 26, 24]);
    expect(spec.series?.[1].data.map(d => d.value)).toEqual([27, 28, 26]);
    expect(spec.series?.[0].data[0].label).toBe('周一');
  });

  it('parses a markdown-table multi-series chart', () => {
    const spec = parseChartSource(`| 日期 | 北京 | 上海 |\n| --- | --- | --- |\n| 周一 | 25 | 27 |\n| 周二 | 26 | 28 |`);
    expect(spec.series?.[0].name).toBe('北京');
    expect(spec.series?.[1].name).toBe('上海');
    expect(spec.series?.[1].data.map(d => d.value)).toEqual([27, 28]);
  });

  it('parses CSV multi-series and defaults series names without a header', () => {
    const spec = parseChartSource('line\nA, 10, 20\nB, 11, 21');
    expect(spec.type).toBe('line');
    expect(spec.series?.[0].name).toBe('系列1');
    expect(spec.series?.[1].name).toBe('系列2');
    expect(spec.series?.[0].data.map(d => d.value)).toEqual([10, 11]);
  });

  it('keeps a numeric first column as the x label (years are not series values)', () => {
    const spec = parseChartSource(`line\n2024 10 20\n2025 15 25\n2026 22 30`);
    expect(spec.series).toHaveLength(2);
    expect(spec.series?.[0].name).toBe('系列1');
    expect(spec.series?.[0].data.map(d => d.label)).toEqual(['2024', '2025', '2026']);
    expect(spec.series?.[0].data.map(d => d.value)).toEqual([10, 15, 22]);
    expect(spec.series?.[1].data.map(d => d.value)).toEqual([20, 25, 30]);
  });

  it('reads headerless equal-length value rows as one series PER ROW (2026-11-03 判例)', () => {
    // session_1793706272041_1：模型写天气宽表（行=系列、每行 7 个等长值），
    // 旧解析按列=系列硬解释 → 7 条鬼折线、每条只有 2 个点，人类无法读。
    // 无 header + 等长(>=3)值行唯一自洽的语义就是行系列（转置归一）。
    const spec = parseChartSource(`type: line\ntitle: 西安未来7天气温（°C）\nunit: °C\n最低温 8 9 8 7 9 7 4\n最高温 14 18 18 19 12 16 16`);
    expect(spec.type).toBe('line');
    expect(spec.series).toHaveLength(2);
    expect(spec.series?.[0].name).toBe('最低温');
    expect(spec.series?.[1].name).toBe('最高温');
    expect(spec.series?.[0].data.map(d => d.value)).toEqual([8, 9, 8, 7, 9, 7, 4]);
    expect(spec.series?.[1].data.map(d => d.value)).toEqual([14, 18, 18, 19, 12, 16, 16]);
  });

  it('keeps single-series weather tables single (categorical columns stay non-numeric)', () => {
    const spec = parseChartSource(`日期 | 天气 | 平均气温 | 风力\n--- | --- | --- | ---\n周一 | 晴 | 25℃ | 3级\n周二 | 阴 | 23℃ | 2级`);
    expect(spec.series).toBeUndefined();
    expect(spec.data).toEqual([
      { label: '周一 / 晴', value: 25 },
      { label: '周二 / 阴', value: 23 },
    ]);
  });

  it('keeps a pie chart with header + multi-columns single-series (no overlapping donuts)', () => {
    const spec = parseChartSource(`type: pie\ntitle: 来源占比\n渠道 线上 线下\n一月 60 40\n二月 55 45`);
    expect(spec.series).toHaveLength(2);
    const option = buildChartOption(spec, false);
    const series = option.series as Array<{ type?: string }>;
    expect(series).toHaveLength(1);
    expect(series[0].type).toBe('pie');
  });

  it('builds an echarts option from a complete weather chart response', () => {
    const spec = parseChartSource(`type：line\ntitle：未来一周天气\nunit：℃\n周一：25℃\n周二：26℃\n周三：24℃`);
    const option = buildChartOption(spec, false);
    const series = option.series as Array<{ type?: string }>;
    expect(series[0].type).toBe('line');
    expect((option.xAxis as { data?: string[] }).data).toEqual(['周一', '周二', '周三']);
    expect(option.title).toMatchObject({ text: '未来一周天气' });
  });
});

describe('buildChartOption', () => {
  const spec = (type: 'bar' | 'hbar' | 'line' | 'pie', data: Array<[string, number]>) => ({
    type,
    title: 'T',
    unit: '个',
    data: data.map(([label, value]) => ({ label, value })),
  });

  it('bar charts map categories to xAxis and values to the series', () => {
    const option = buildChartOption(spec('bar', [['A', 3], ['B', 7]]), false);
    const series = option.series as Array<{ type?: string; data?: Array<{ value: number }>; itemStyle?: { borderRadius?: number[] } }>;
    expect(series[0].type).toBe('bar');
    expect((option.xAxis as { data?: string[] }).data).toEqual(['A', 'B']);
    expect(series[0].data?.map(d => d.value)).toEqual([3, 7]);
    expect(series[0].itemStyle?.borderRadius).toEqual([6, 6, 0, 0]);
  });

  it('hbar maps categories to the inverted yAxis (first item on top)', () => {
    const option = buildChartOption(spec('hbar', [['A', 1], ['B', 2]]), false);
    const yAxis = option.yAxis as { inverse?: boolean; data?: string[] };
    expect((option.series as Array<{ type?: string }>)[0].type).toBe('bar');
    expect(yAxis.inverse).toBe(true);
    expect(yAxis.data).toEqual(['A', 'B']);
  });

  it('line charts use a line series with a gradient area fill', () => {
    const option = buildChartOption(spec('line', [['a', 1], ['b', 2]]), false);
    expect((option.series as Array<{ type?: string }>)[0].type).toBe('line');
    const area = (option.series as Array<{ areaStyle?: { color?: { type?: string } } }>)[0].areaStyle;
    expect(area?.color?.type).toBe('linear');
  });

  it('pie charts use donut radius, per-slice colors, and a vertical legend', () => {
    const option = buildChartOption(spec('pie', [['X', 25], ['Y', 75]]), false);
    const series = (option.series as Array<{ type?: string; radius?: string[]; data?: Array<{ value: number }> }>)[0];
    expect(series.type).toBe('pie');
    expect(series.radius).toEqual(['42%', '68%']);
    expect(series.data?.map(d => d.value)).toEqual([25, 75]);
    expect(option.legend).toMatchObject({ orient: 'vertical' });
  });

  it('throws for a pie with no positive values', () => {
    expect(() => buildChartOption(spec('pie', [['a', 0]]), false)).toThrow('positive');
  });

  it('appends the unit to axis-triggered tooltip lines', () => {
    const option = buildChartOption(spec('bar', [['A', 3], ['B', 7]]), false) as unknown as {
      tooltip: { formatter: (params: Array<{ name: string; value: number }>) => string };
    };
    expect(option.tooltip.formatter([{ name: 'A', value: 3 }])).toBe('A: 3个');
  });

  it('dark theme swaps text and palette colors', () => {
    const light = buildChartOption(spec('bar', [['A', 1]]), false);
    const dark = buildChartOption(spec('bar', [['A', 1]]), true);
    const lText = (light.textStyle as { color?: string }).color;
    const dText = (dark.textStyle as { color?: string }).color;
    expect(lText).not.toBe(dText);
    const lSeries = (light.series as Array<{ data?: Array<{ itemStyle: { color: string } }> }>)[0];
    const dSeries = (dark.series as Array<{ data?: Array<{ itemStyle: { color: string } }> }>)[0];
    expect(lSeries.data?.[0].itemStyle.color).not.toBe(dSeries.data?.[0].itemStyle.color);
  });

  it('keeps model labels as plain data strings (no HTML injection path)', () => {
    const option = buildChartOption({
      type: 'bar',
      title: '<script>alert(1)</script>',
      unit: '',
      data: [{ label: '<img onerror=x>', value: 1 }],
    }, false);
    expect((option.xAxis as { data?: string[] }).data).toEqual(['<img onerror=x>']);
    // echarts renders labels as SVG text nodes (never parsed HTML), so the raw
    // string is safe by construction.
    expect(option.title).toMatchObject({ text: '<script>alert(1)</script>' });
  });

  it('keeps every long label instead of truncating', () => {
    const label = '2026年第一季度华东区域销售额';
    const option = buildChartOption({ type: 'bar', title: '', unit: '', data: [{ label, value: 12 }] }, false);
    expect((option.xAxis as { data?: string[] }).data).toEqual([label]);
  });

  it('shows line symbols only up to 12 points', () => {
    const many = buildChartOption(spec('line', Array.from({ length: 20 }, (_, i) => [`k${i}`, i])), false);
    expect((many.series as Array<{ showSymbol?: boolean }>)[0].showSymbol).toBe(false);
    const few = buildChartOption(spec('line', [['a', 1], ['b', 2]]), false);
    expect((few.series as Array<{ showSymbol?: boolean }>)[0].showSymbol).toBe(true);
  });
});

describe('buildChartOption multi-series', () => {
  const multiSpec = {
    type: 'line' as const,
    title: '双城气温',
    unit: '℃',
    data: [{ label: '周一', value: 25 }],
    series: [
      { name: '北京', data: [{ label: '周一', value: 25 }, { label: '周二', value: 26 }] },
      { name: '上海', data: [{ label: '周一', value: 27 }, { label: '周二', value: 28 }] },
    ],
  };

  it('emits one line series per named column', () => {
    const option = buildChartOption(multiSpec, false);
    const series = option.series as Array<{ name?: string; type?: string; data?: number[] }>;
    expect(series).toHaveLength(2);
    expect(series[0].name).toBe('北京');
    expect(series[0].type).toBe('line');
    expect(series[0].data).toEqual([25, 26]);
    expect(series[1].data).toEqual([27, 28]);
  });

  it('shows a legend and an axis-linked tooltip with the unit on every series line', () => {
    const option = buildChartOption(multiSpec, false) as unknown as {
      legend: { top: number | string };
      tooltip: { trigger: string; formatter: (params: Array<{ seriesName: string; name: string; value: number }>) => string };
    };
    expect(option.legend).toBeTruthy();
    expect(option.tooltip.trigger).toBe('axis');
    const out = option.tooltip.formatter([
      { seriesName: '北京', name: '周一', value: 25 },
      { seriesName: '上海', name: '周一', value: 27 },
    ]);
    expect(out).toContain('周一');
    expect(out).toContain('北京: 25℃');
    expect(out).toContain('上海: 27℃');
  });

  it('renders grouped bars for multi-series bar charts', () => {
    const option = buildChartOption({ ...multiSpec, type: 'bar' }, false);
    const series = option.series as Array<{ type?: string; name?: string }>;
    expect(series).toHaveLength(2);
    expect(series[0].type).toBe('bar');
    expect(series[1].name).toBe('上海');
  });
});

// ── Scatter / kline / radar / hierarchy chart families ──

describe('parseChartSource new families', () => {
  it('parses scatter `name x y` rows into points', () => {
    const spec = parseChartSource(`type: scatter
title: 身高体重
小明 170 65
小红 160 50`);
    expect(spec.type).toBe('scatter');
    expect(spec.scatter).toEqual([
      {
        name: '数据',
        points: [
          { name: '小明', value: [170, 65] },
          { name: '小红', value: [160, 50] },
        ],
      },
    ]);
  });

  it('maps 散点图 / k线 / 雷达图 / 矩形树图 / 旭日图 shorthand to the right type', () => {
    expect(parseChartSource('散点图\nA 1 2\nB 3 4').type).toBe('scatter');
    expect(parseChartSource('k线图\nD 1 2 0 3\nE 2 3 1 4').type).toBe('kline');
    expect(parseChartSource('雷达图\n速度 攻击\nA 80 90').type).toBe('radar');
    expect(parseChartSource('矩形树图\nA 1\nB 2').type).toBe('treemap');
    expect(parseChartSource('旭日图\nA 1\nB 2').type).toBe('sunburst');
    expect(parseChartSource('树\n公司\n  技术部').type).toBe('tree');
  });

  it('parses kline rows as open/close/low/high candles', () => {
    const spec = parseChartSource(`kline
日期 开盘 收盘 最低 最高
2026-08-01 10 12 9 13
2026-08-02 12 11 10 12`);
    expect(spec.type).toBe('kline');
    expect(spec.ohlc).toEqual([
      { date: '2026-08-01', value: [10, 12, 9, 13] },
      { date: '2026-08-02', value: [12, 11, 10, 12] },
    ]);
  });

  it('parses radar indicators + per-row series values', () => {
    const spec = parseChartSource(`type: radar
indicators: 速度 攻击 防御
A 80 90 70
B 60 70 80`);
    expect(spec.type).toBe('radar');
    expect(spec.indicators).toEqual(['速度', '攻击', '防御']);
    expect(spec.radarData).toEqual([
      { name: 'A', value: [80, 90, 70] },
      { name: 'B', value: [60, 70, 80] },
    ]);
  });

  it('parses indentation-based tree DSL', () => {
    const spec = parseChartSource(`type: tree
公司
  技术部
    前端
    后端
  市场部`);
    expect(spec.tree).toEqual({
      name: '公司',
      children: [
        { name: '技术部', children: [{ name: '前端' }, { name: '后端' }] },
        { name: '市场部' },
      ],
    });
  });

  it('parses treemap DSL with values and sums missing parent values', () => {
    const spec = parseChartSource(`type: treemap
销售
  电子 500
    手机 300
    电脑 200
  家电 300`);
    expect(spec.tree).toEqual({
      name: '销售',
      children: [
        { name: '电子', value: 500, children: [{ name: '手机', value: 300 }, { name: '电脑', value: 200 }] },
        { name: '家电', value: 300 },
      ],
      value: 800,
    });
  });

  it('accepts JSON for all new families', () => {
    const scatter = parseChartSource(JSON.stringify({
      type: 'scatter', data: [['A', 1, 2], ['B', 3, 4]],
    }));
    expect(scatter.scatter?.[0].points).toContainEqual({ name: 'A', value: [1, 2] });

    const kline = parseChartSource(JSON.stringify({
      type: 'kline', data: [['D1', 10, 12, 9, 13]],
    }));
    expect(kline.ohlc).toEqual([{ date: 'D1', value: [10, 12, 9, 13] }]);

    const radar = parseChartSource(JSON.stringify({
      type: 'radar', indicators: ['速度'], data: [['A', 80]],
    }));
    expect(radar.indicators).toEqual(['速度']);
    expect(radar.radarData).toEqual([{ name: 'A', value: [80] }]);

    const tree = parseChartSource(JSON.stringify({
      type: 'tree', data: { name: '根', children: [{ name: '子' }] },
    }));
    expect(tree.tree).toEqual({ name: '根', children: [{ name: '子' }] });

    const sunburst = parseChartSource(JSON.stringify({
      type: 'sunburst', data: [['A', 1], ['B', 2]],
    }));
    expect(sunburst.tree?.children).toHaveLength(2);
    expect(sunburst.tree?.value).toBe(3);
  });
});

describe('buildChartOption new families', () => {
  it('scatter maps points to value axes and a scatter series', () => {
    const option = buildChartOption(parseChartSource('scatter\nA 1 2\nB 3 4'), false);
    const series = option.series as Array<{ type?: string; data?: Array<{ value: number[]; name: string }> }>;
    expect(series[0].type).toBe('scatter');
    expect(series[0].data).toEqual([{ value: [1, 2], name: 'A' }, { value: [3, 4], name: 'B' }]);
    expect((option.xAxis as { type?: string }).type).toBe('value');
    expect((option.yAxis as { type?: string }).type).toBe('value');
  });

  it('kline renders a candlestick series with scale on the value axis', () => {
    const option = buildChartOption(parseChartSource('kline\nD1 10 12 9 13\nD2 12 11 10 12'), false);
    const series = option.series as Array<{ type?: string; data?: number[][] }>;
    expect(series[0].type).toBe('candlestick');
    expect(series[0].data).toEqual([[10, 12, 9, 13], [12, 11, 10, 12]]);
    expect((option.yAxis as { scale?: boolean }).scale).toBe(true);
  });

  it('radar renders a radar series with indicators and a legend', () => {
    const option = buildChartOption(parseChartSource('radar\nindicators: 速度 攻击\nA 80 90\nB 60 70'), false);
    const series = option.series as Array<{ type?: string; data?: Array<{ name: string; value: number[] }> }>;
    expect(series[0].type).toBe('radar');
    expect(series[0].data?.map((r) => ({ name: r.name, value: r.value }))).toEqual([
      { name: 'A', value: [80, 90] },
      { name: 'B', value: [60, 70] },
    ]);
    expect((option.radar as { indicator?: Array<{ name: string; max: number }> }).indicator?.map((i) => i.name)).toEqual(['速度', '攻击']);
    // Each axis max scales above its largest data value so shapes never clip.
    const indicatorMax = (option.radar as { indicator?: Array<{ name: string; max: number }> }).indicator ?? [];
    expect(indicatorMax[0].max).toBeGreaterThan(80);
    expect(indicatorMax[1].max).toBeGreaterThan(90);
  });

  it('tree renders a tree series carrying the root node', () => {
    const option = buildChartOption(parseChartSource('tree\n公司\n  技术部'), false);
    const series = option.series as Array<{ type?: string; data?: Array<Record<string, unknown>> }>;
    expect(series[0].type).toBe('tree');
    expect(series[0].data).toEqual([{ name: '公司', children: [{ name: '技术部' }] }]);
  });

  it('treemap and sunburst render with their series types', () => {
    const tm = buildChartOption(parseChartSource('treemap\n销售\n  电子 500'), false);
    expect((tm.series as Array<{ type?: string }>)[0].type).toBe('treemap');
    const sb = buildChartOption(parseChartSource('sunburst\n销售\n  电子 500'), false);
    expect((sb.series as Array<{ type?: string }>)[0].type).toBe('sunburst');
  });
});

// ── diffLines (repair-diff viewer core — pure, no DOM) ──

describe('diffLines (original vs repaired source)', () => {
  it('returns per-line same rows for identical sources', () => {
    expect(diffLines('A\nB\nC', 'A\nB\nC')).toEqual([
      { kind: 'same', left: 'A', right: 'A' },
      { kind: 'same', left: 'B', right: 'B' },
      { kind: 'same', left: 'C', right: 'C' },
    ]);
  });

  it('marks a pure trailing addition', () => {
    expect(diffLines('A', 'A\nB')).toEqual([
      { kind: 'same', left: 'A', right: 'A' },
      { kind: 'changed', left: undefined, right: 'B' },
    ]);
  });

  it('marks a pure removal', () => {
    expect(diffLines('A\nB', 'A')).toEqual([
      { kind: 'same', left: 'A', right: 'A' },
      { kind: 'changed', left: 'B', right: undefined },
    ]);
  });

  it('pairs adjacent removed/added runs into aligned changed rows', () => {
    // `A X Y B` vs `A X2 B`: the X→X2 replacement and the Y removal read as
    // one aligned block (red-left/green-right) instead of misaligned rows.
    expect(diffLines('A\nX\nY\nB', 'A\nX2\nB')).toEqual([
      { kind: 'same', left: 'A', right: 'A' },
      { kind: 'changed', left: 'X', right: 'X2' },
      { kind: 'changed', left: 'Y', right: undefined },
      { kind: 'same', left: 'B', right: 'B' },
    ]);
  });

  it('handles empty and one-sided inputs without phantom empty lines', () => {
    expect(diffLines('', '')).toEqual([]);
    expect(diffLines('A', '')).toEqual([{ kind: 'changed', left: 'A', right: undefined }]);
    expect(diffLines('', 'A')).toEqual([{ kind: 'changed', left: undefined, right: 'A' }]);
    // A trailing-newline difference alone must not render an empty diff row.
    expect(diffLines('A\n', 'A')).toEqual([
      { kind: 'same', left: 'A', right: 'A' },
    ]);
  });

  it('keeps a real blank final line (source that ends with a newline)', () => {
    expect(diffLines('A\n\n', 'A\n')).toEqual([
      { kind: 'same', left: 'A', right: 'A' },
      { kind: 'changed', left: '', right: undefined },
    ]);
  });

  it('aligns a real-world mermaid repair: unclosed label closer', () => {
    const original = 'graph TD\n  A[\"Server\"] --> B[\"DB\"]\n  B --query--> C[(db)'; // cut: label closer missing
    const repaired = 'graph TD\n  A[\"Server\"] --> B[\"DB\"]\n  B --query--> C[(db)]';
    const rows = diffLines(original, repaired);
    expect(rows[0]).toEqual({ kind: 'same', left: 'graph TD', right: 'graph TD' });
    const changed = rows.filter((r) => r.kind === 'changed');
    expect(changed).toHaveLength(1);
    expect(changed[0].left).toBe('  B --query--> C[(db)');
    expect(changed[0].right).toBe('  B --query--> C[(db)]');
  });

  it('falls back to positional rows on huge inputs instead of building an O(n·m) table', () => {
    const original = Array.from({ length: 3000 }, (_, i) => `line ${i}`);
    const repaired = [...original];
    repaired[1500] = 'line 1500 changed';
    const rows = diffLines(original.join('\n'), repaired.join('\n'));
    expect(rows).toHaveLength(3000);
    expect(rows[1500]).toEqual({ kind: 'changed', left: 'line 1500', right: 'line 1500 changed' });
    expect(rows[1499].kind).toBe('same');
  });

  it('uses the positional fallback once the LCS budget drops below ~1M cells', () => {
    const original = Array.from({ length: 1001 }, (_, i) => `line ${i}`);
    const repaired = [...original.slice(0, 5), 'inserted', ...original.slice(5)];
    const rows = diffLines(original.join('\n'), repaired.join('\n'));
    expect(rows[4]).toEqual({ kind: 'same', left: 'line 4', right: 'line 4' });
    // 位置对拍不做插入后的错位重对齐：插入点之后整段标 changed。
    expect(rows[5].kind).toBe('changed');
    expect(rows[6].kind).toBe('changed');
  });
});

// The mermaid card must follow the SHARED .diagram-slot state machine —
// loading → preview/error, driven by setDiagramState() in markdown.ts. A
// retired v0.x contract instead keyed the SVG's visibility to
// data-state="arrived" (a state nothing has written in many versions) while
// .mermaid-target itself stayed opacity:0 + position:absolute — so every
// successfully rendered flowchart was an invisible overlay on a blank card
// (user report: “帮我快速绘制一个最简单的登录流程图” → 空白).
describe('mermaid slot CSS contract', () => {
  const css = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
  const src = readFileSync(new URL('../markdown.ts', import.meta.url), 'utf8');

  it('keys mermaid visibility only to states the renderer actually sets', () => {
    // The dead "arrived" state must stay gone — nothing writes it, and a
    // visibility rule keyed to it hides the diagram forever.
    expect(css).not.toContain('data-state="arrived"');
    // The invisible overlay must stay gone: .mermaid-target is the slot's
    // .diagram-preview element and visibility comes from the generic
    // .diagram-slot[data-state] rules, so the base rule carries neither
    // position:absolute nor opacity.
    expect(css).not.toContain('.bubble .mermaid-target {');
    // The renderer side of the contract: a successful render lands in
    // preview state (which the generic CSS makes visible).
    expect(src).toContain("setDiagramState(slot, 'preview')");
  });

  it('sizes the rendered SVG like puml — natural size, shrink to fit', () => {
    expect(css).toContain('.bubble .mermaid-slot .mermaid-target svg {');
    expect(css).toContain('width: auto');
  });
});

// ```paint — declarative canvas illustration channel, wired exactly like
// ```chart (same diagramSlot state machine). These pins guard the seams that
// historically broke the map channel when forgotten (slotFenceLang, retry
// dispatch) plus the paint-specific export path.
describe('paint code blocks', () => {
  it('renders a ```paint block as a .paint-slot (no raw code block)', () => {
    const html = renderer.code({ text: '{"width":10,"height":10,"shapes":[]}', lang: 'paint', type: 'code', raw: 'x' } as never);
    expect(html).toContain('class="diagram-slot paint-slot"');
    expect(html).toContain('data-diagram-kind="paint"');
    expect(html).toContain('paint-target');
    expect(html).toContain('diagram-download-btn');
    expect(html).not.toContain('<pre><code');
  });

  it('an un-tagged JSON block stays a plain code block (no paint alias)', () => {
    const html = renderer.code({ text: '{"shapes":[]}', lang: 'json', type: 'code', raw: 'x' } as never);
    expect(html).toContain('<pre><code');
    expect(html).not.toContain('paint-slot');
  });

  it('keeps the streaming + wiring contract intact', () => {
    const src = readFileSync(new URL('../markdown.ts', import.meta.url), 'utf8');
    const css = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
    // DiagramKind union knows paint.
    expect(src).toContain("'mermaid' | 'svg' | 'chart' | 'puml' | 'paint'");
    // slotFenceLang — the ONE switch that keeps a growing fence's slot stable
    // across diff ticks (missing it was the map flicker class of bug). 刀 2
    // 注册化后它查 routeOf（静态表+运行时自定义）的 stream:true，不再是手写清单。
    expect(src).toContain('return routeOf(l)?.stream === true;');
    // Closed-fence kick AND the retry button dispatch must both run the paint
    // renderer — a missing retry arm silently reruns PlantUML instead. 刀 2
    // 注册化后两处分发都查 KIND_PIPELINE，paint 条目在此。
    expect(src).toContain('paint: { render: renderPaintNodes, bind: bindPaintPopup }');
    expect(src).toContain('pipeline.render(container).then(() => pipeline.bind(container))');
    expect(src).toContain('pipeline.render(host).then(() => pipeline.bind(host))');
    // The completion pipeline renders paint through the document-order
    // dispatcher (blockSerialTiming), and binds it like the other kinds.
    expect(src).toContain("slot.classList.contains('paint-slot')");
    expect(src).toContain('bindPaintPopup(container);');
    // Loading card is pre-shaped to the finished aspect ratio.
    expect(src).toContain("'--paint-aspect'");
    // PNG export parses the paint spec and rasterizes via renderPaintToBlob.
    // spec.background present → undefined (drawScene draws it, gradients
    // included); absent → the theme card color. null would mean
    // force-transparent and would vanish dark art on the white viewer.
    expect(src).toContain('renderPaintToBlob(spec, spec.background ? undefined : cardBg, 2)');
    // Export filename: paint JSON must not fall into chart's title extractor
    // (the dedicated branch is diagramSourceName's first check).
    expect(src).toContain("if (kind === 'paint') {");
    expect(src).toContain("return 'paint';");
    // Layout: loading placeholder takes the final aspect ratio (not the
    // generic 360px square), canvas scales to the card width. The paint rule
    // MUST out-specify the generic .diagram-slot rule that appears LATER in
    // the file — same specificity would lose the cascade.
    expect(css).toContain('.bubble .diagram-slot.paint-slot[data-state="loading"]');
    expect(css).toContain('.paint-target canvas');
  });
});

// 流式偶发中断三修(2026-10-18):lexer 对某类半截输入持续抛错时,旧行为
// 「保留旧帧」意味着画面永久冻结——token 还在到,气泡一动不动,用户看到的
// 就是输出中断。钉住降级路径(raw 文本续帧)、单拍渲染失败的自愈循环,以及
// KaTeX memo(活跃块每拍重算已闭合公式的主线程税)。
describe('流式渲染韧性(lexer 降级 / 渲染自愈 / KaTeX memo)', () => {
  const src = readFileSync(new URL('../markdown.ts', import.meta.url), 'utf8');

  it('lexer 失败降级为整帧 raw 文本,不再裸退保留旧帧', () => {
    const catchAt = src.indexOf('degrading to raw text');
    expect(catchAt).toBeGreaterThan(-1);
    const body = src.slice(catchAt, catchAt + 400);
    expect(body).toContain('container.replaceChildren()');
    expect(body).toContain("raw.className = 'stream-raw'");
    // 降级路径同样受尾部窗口约束（2026-11-10 活锁判例）：巨型文本全量塞
    // textContent 每拍 O(N)，slice ? slice.view : text 是契约不是实现细节。
    expect(body).toContain('raw.textContent = slice ? slice.view : text');
  });

  it('单拍渲染失败保留 lastRenderedText,下一帧带新文本重试', () => {
    const guard = src.indexOf('streaming render failed; keeping last frame');
    expect(guard).toBeGreaterThan(-1);
    const body = src.slice(guard, guard + 140);
    // 失败路径不更新 lastRenderedText——更新了,失败帧就被当成已渲染。
    expect(body).not.toContain('lastRenderedText =');
    expect(body).toContain('return;');
  });

  it('KaTeX 结果按 (displayMode, tex) memo,有界淘汰最旧', () => {
    expect(src).toContain('const KATEX_MEMO_CAP = 512;');
    expect(src).toContain('const katexMemo = new Map<string, string>();');
    expect(src).toContain("const key = `${displayMode ? 'B' : 'I'}\\u0000${trimmed}`;");
    expect(src).toContain('if (hit !== undefined) return hit;');
    expect(src).toContain('katexMemo.delete(katexMemo.keys().next().value as string);');
  });
});

// 本机绝对路径图片的 asset protocol 转换(2026-10-30「主题风格一览」判例):
// 技能生成的 `![图](/Users/…/theme-style-grid.png)` 曾因 src 按同源相对 URL
// 解析而全死。真机转换行为读不到 __TAURI_INTERNALS__,这里钉:无 Tauri 时
// 原样直出(不破坏浏览器 dev)、接线点全在(渲染器/流式/清洗/配置)。
describe('markdown 图片的本机绝对路径(asset protocol)', () => {
  it('scheme-less 绝对路径保留为图片;无 Tauri 运行时时 src 原样', () => {
    const html = renderer.image({ href: '/Users/me/.pure/skills/x/a.png', title: null, text: '图' } as never);
    expect(html).toContain('<img');
    expect(html).toContain('/Users/me/.pure/skills/x/a.png');
  });

  it('https 与协议相对路径不经转换,原样输出', () => {
    const https = renderer.image({ href: 'https://img.shields.io/badge/x.svg', title: null, text: '' } as never);
    expect(https).toContain('src="https://img.shields.io/badge/x.svg"');
    const proto = renderer.image({ href: '//host/p.png', title: null, text: '' } as never);
    expect(proto).toContain('src="//host/p.png"');
  });

  it('非图片形态的 scheme 拒绝依旧(file:/javascript: → 只剩 alt)', () => {
    const file = renderer.image({ href: 'file:///etc/passwd', title: null, text: 'bad' } as never);
    expect(file).not.toContain('<img');
    expect(file).toBe('bad');
  });

  it('接线点全在:转换调用/流式渲染器/DOMPurify 放行/assetProtocol 开启', () => {
    const src = readFileSync(new URL('../markdown.ts', import.meta.url), 'utf8');
    expect(src).toContain('attr(assetUrlFor(src))');
    expect(src).toContain('streamRenderer.image = ');
    expect(src).toContain('convertFileSrc');
    expect(src).toContain('ADD_URI_SAFE_ATTR');
    // 真正的加载闸门:asset protocol 必须开着,否则转换出的 asset:// URL
    // 被 Rust 侧拒绝(webview 拿到 403),图还是死的。
    const conf = readFileSync('src-tauri/tauri.conf.json', 'utf8');
    expect(conf).toContain('"assetProtocol"');
    expect(conf).toContain('"enable": true');
  });
});

// 刀 6 校验真话回流（2026-11-03）：渲染层的错误卡/自动修复对模型全盲，
// record→take 把校验事实注入下一回合 user-turn（envFacts 区）。聚合封顶、
// 读即清——事件器是模块级 let（bun test 单进程跨文件污染判例）。CI 三连红
// 判例：paintStreaming.test 这类 happy-dom 文件真跑完整渲染管线（CI 文件序
// 与本地不同，它先跑），paint parse 失败真的触发 record——残留必须无条件
// 清（beforeEach/afterEach），清的动作不能与「期待空」断言绑在一起。
describe('form validation truth feedback（刀 6）', () => {
  beforeEach(() => takeFormValidationFeedback());
  afterEach(() => takeFormValidationFeedback());
  it('aggregates per lang+outcome with counts, clears on read, empty when quiet', () => {
    expect(takeFormValidationFeedback()).toBe(''); // beforeEach 刚清过：无事件=空串（纯行为断言）
    recordFormValidation('chart', 'failed', '渲染失败（缺闭合）');
    recordFormValidation('chart', 'failed', '渲染失败（缺闭合）');
    recordFormValidation('chart', 'repaired');
    recordFormValidation('map', 'failed', 'marker lat 超范围');
    const line = takeFormValidationFeedback();
    expect(line).toContain('chart FAILED ×2 (渲染失败（缺闭合）)');
    expect(line).toContain('chart auto-repaired');
    expect(line).toContain('map FAILED (marker lat 超范围)');
    expect(line).toContain('presentation_guide form:"<id>"');
    // 读即清：第二次读为空。
    expect(takeFormValidationFeedback()).toBe('');
  });

  it('caps aggregation at 5 rows with an and-N-more tail', () => {
    expect(takeFormValidationFeedback()).toBe('');
    for (let i = 0; i < 7; i++) recordFormValidation(`form${i}`, 'failed', 'x');
    const line = takeFormValidationFeedback();
    expect(line).toContain('and 2 more');
    expect(line).toContain('form4 FAILED');
    expect(line).not.toContain('form5 FAILED');
    expect(takeFormValidationFeedback()).toBe('');
  });

  it('truncates long details to keep the injected line bounded', () => {
    expect(takeFormValidationFeedback()).toBe('');
    recordFormValidation('chart', 'failed', 'x'.repeat(500));
    const line = takeFormValidationFeedback();
    expect(line.length).toBeLessThan(400);
    expect(line).toContain('x'.repeat(120));
  });
});

// 「图先于文」时序硬保证（2026-11-03 用户定调 + 真机判例：map gate 旧实现
// 「kick 即放行」让说明文字抢在图前面）。gate 是 DOM 交互逻辑 headless 测
// 不了，按本文件「接线点全在」先例用源码形态锚锁三件行为。
describe('diagram-first timing (hold-to-settle gates)', () => {
  const src = () => readFileSync(new URL('../markdown.ts', import.meta.url), 'utf8');

  it('map gate holds until settle, not until kicked', () => {
    const s = src();
    // 已 kick 仍 loading 时必须有 hold-since 计时与 settle 判定——不再裸 return false。
    expect(s).toContain("el.getAttribute('data-hold-since')");
    expect(s).toContain('data-hold-released');
  });

  it('the hold budget is a 15s dead-chain fuse, not a 2.5s pacing release', () => {
    const s = src();
    expect(s).toContain('const DIAGRAM_HOLD_BUDGET_MS = 15_000;');
    // 旧值不得复活：2.5s 把常态慢渲染全漏给了文字（真机判例）。
    expect(s).not.toContain('= 2500;');
  });

  it('tile retry exhaustion lands a terminal error state (settle must be reachable)', () => {
    const s = src();
    // 终态文案带瓦片链最后失败详情（2026-11-05 判例：通用「瓦片全部失败」
    // 让真凶不可观测）；无详情时回落通用文案。
    expect(s).toContain('const detail = slot.dataset.mapErrorDetail;');
    expect(s).toContain('? `${t(\'diagram.tilesFailed\')}（${detail}）`');
    expect(s).toContain(': t(\'diagram.tilesFailed\'));');
    expect(s).toContain('MAX_SILENT_MAP_RETRIES');
  });

  it('tile failures surface their detail on the first hop, not after exhaustion', () => {
    const s = src();
    // 真话第一跳回流：静默重试保持 loading 是设计，但失败原因必须即刻进
    // 校验事件（下一轮 envFacts 可见），并挂 slot 备错误卡取用。
    expect(s).toContain("recordFormValidation('map', 'failed', detail ?? 'tiles unsettled')");
    expect(s).toContain('slot.dataset.mapErrorDetail = detail ?? \'\';');
    // renderMapInto 的 throw 不再空吞（marker+瓦片一起死时 spinner 不该是
    // 唯一症状）：console + 校验事件 + 重试链都要接住。
    expect(s).toContain("console.error('[pure] map render failed:', detail)");
    expect(s).toContain("recordFormValidation('map', 'failed', `render: ${detail}`)");
  });
});

// ── hljs 高亮预算（P2-1，2026-11-13 性能审计）────────────────────────────
// 整条消息的同步高亮总预算：预算内块同步高亮，超预算块懒高亮（进视口才
// 跑），超单块闸的巨块保持纯文本。partitionHljsBudget 是 highlightAll 的
// 可测内核（索引语义，同长度块无歧义）。
describe('partitionHljsBudget', () => {
  const SKIP = 30_000;
  const BUDGET = 100_000;

  it('budget 内全部同步，超预算块进懒组，巨块出局', () => {
    // 所有 sync/lazy 候选都必须 ≤ 单块闸（30k），超闸是 skip 语义。
    const lengths = [30_000, 30_000, 30_000, 20_000, 29_000];
    const plan = partitionHljsBudget(lengths, BUDGET, SKIP);
    expect(plan).toEqual(['sync', 'sync', 'sync', 'sync', 'lazy']);
  });

  it('预算用尽后后续块转懒（先到先得）', () => {
    expect(partitionHljsBudget([30_000, 30_000, 30_000, 10_000, 1], BUDGET, SKIP))
      .toEqual(['sync', 'sync', 'sync', 'sync', 'lazy']);
    // 预算还剩 1 时下一小块仍能搭上同步车（remaining>0 即 sync）。
    expect(partitionHljsBudget([30_000, 30_000, 30_000, 9_999, 1], BUDGET, SKIP))
      .toEqual(['sync', 'sync', 'sync', 'sync', 'sync']);
  });

  it('单块超闸直接 skip，不消耗预算', () => {
    const plan = partitionHljsBudget([31_000, 30_000, 30_000], BUDGET, SKIP);
    expect(plan).toEqual(['skip', 'sync', 'sync']);
  });

  it('全空与全巨块边界', () => {
    expect(partitionHljsBudget([], BUDGET, SKIP)).toEqual([]);
    expect(partitionHljsBudget([99_999, 31_000], BUDGET, SKIP)).toEqual(['skip', 'skip']);
  });
});

// 图表失败分类（2026-11-17）：重试按钮只准出现在「重跑真可能好」的失败类
// 上。确定性失败（截断/缺数据/乱码/格式）不给假重试，按类给具体出路文案；
// 渲染器内部错才可重试（mountEchart 防御回收已闭环）。
describe('classifyChartFailure — 错误类分容错（2026-11-17）', () => {
  const parseErrorOf = (source: string): unknown => {
    try {
      parseChartSource(source);
      return new Error('did not throw');
    } catch (err) {
      return err;
    }
  };

  it('empty source → empty，不可重试', () => {
    const failure = classifyChartFailure('  ', parseErrorOf('  '));
    expect(failure.kind).toBe('empty');
    expect(failure.retryable).toBe(false);
  });

  it('truncated JSON（括号不闭合）→ truncated，不可重试——错误措辞会说谎，结构信号不会', () => {
    const source = '{"type":"bar","data":[[1,2]';
    const failure = classifyChartFailure(source, parseErrorOf(source));
    expect(failure.kind).toBe('truncated');
    expect(failure.retryable).toBe(false);
  });

  it('truncated JSON 掉进兜底行解析器（抛缺数据行）仍判截断', () => {
    // 真机形态：JSON 没写完 → JSON 修复救不回 → 行解析器把它当数据行、
    // 抛「缺数据行」。截断的结构判定必须排在错误消息匹配之前。
    const source = '{"type":"bar","labels":["一","二"],"series":[{"name":"销量","data":[25,26';
    const failure = classifyChartFailure(source, parseErrorOf(source));
    expect(failure.kind).toBe('truncated');
  });

  it('有内容但无可绘制数值 → missing，不可重试', () => {
    const source = '{"type":"bar","labels":[]}';
    const failure = classifyChartFailure(source, parseErrorOf(source));
    expect(failure.kind).toBe('missing');
    expect(failure.retryable).toBe(false);
  });

  it('乱码（U+FFFD）→ encoding，不可重试', () => {
    const source = '{"type":"bar","title":"\uFFFD\uFFFD\uFFFD"}\uFFFD';
    const failure = classifyChartFailure(source, parseErrorOf(source));
    expect(failure.kind).toBe('encoding');
    expect(failure.retryable).toBe(false);
  });

  it('格式错（括号闭合、无乱码、解析失败）→ format，不可重试', () => {
    const source = '{"type":"bar","data":[[1,2]],,,}';
    const failure = classifyChartFailure(source, parseErrorOf(source));
    expect(failure.kind).toBe('format');
    expect(failure.retryable).toBe(false);
  });

  it('渲染段：pie 全零（确定性数据错）→ missing 不可重试；echarts 内部错 → render 可重试', () => {
    const pieZero = classifyChartFailure('{"type":"pie"}', new Error('pie chart needs positive values'), 'render');
    expect(pieZero.kind).toBe('missing');
    expect(pieZero.retryable).toBe(false);
    const internal = classifyChartFailure('{"type":"bar","data":[[1,2]]}', new Error('setOption failed'), 'render');
    expect(internal.kind).toBe('render');
    expect(internal.retryable).toBe(true);
  });

  it('合法行 DSL 不被结构判定误伤（不以 { [ 开头 → 不判截断）', () => {
    const failure = classifyChartFailure('type: bar\n一月 120', new Error('chart needs at least one data row'));
    expect(failure.kind).toBe('missing');
  });
});
