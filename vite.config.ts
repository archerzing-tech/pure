import { createReadStream, existsSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { Plugin, ResolvedConfig } from 'vite';
import { defineConfig } from 'vite';

// The big lazy chunks are imported dynamically from markdown.ts — WITHOUT an
// explicit include, the dev server discovers them on FIRST use (minutes into a
// conversation, when the first map/chart/diagram renders). If that lands on a
// re-optimization, the in-flight import dies with an initialization-order
// error ("Cannot access uninitialized variable") that reads as a broken
// map/chart. Pre-bundling them at server start removes the whole failure class
// in dev; the production build is unaffected. The PlantUML engine and the
// bundles it loads on demand (themes / emoji / openiconic, all local) join the
// list for the same reason.
const LAZY_DIAGRAM_DEPS = [
  'leaflet',
  'echarts',
  'mermaid',
  '@plantuml/core',
  '@plantuml/core/themes.js',
  '@plantuml/core/emoji.js',
  '@plantuml/core/openiconic.js',
  'lottie-web/build/player/lottie_light',
];

const require = createRequire(import.meta.url);
const APP_VERSION = JSON.parse(readFileSync(join(import.meta.dirname, 'package.json'), 'utf8')).version as string;

// 构建戳（2026-09-22）：git 短哈希 + 构建时间随 define 烤进包里，显示在
// 设置 → Updates 的版本行。Tauri 不热更新——装机后必须能一眼分辨跑的是
// 不是新二进制，否则修了等于没修（插话重设计验证时踩过）。
let BUILD_HASH = 'nogit';
try {
  BUILD_HASH = execSync('git rev-parse --short HEAD', { cwd: import.meta.dirname, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
} catch { /* not a git checkout */ }
const BUILD_TIME = new Date().toLocaleString('zh-CN', { hour12: false });
const BUILD_INFO = `${BUILD_HASH} · ${BUILD_TIME}`;
let ORT_WASM_DIR = dirname(require.resolve('onnxruntime-web/ort-wasm-simd-threaded.wasm'));
let ORT_OUTPUT_DIR = join(process.cwd(), 'dist');
const ORT_WASM_FILES = [
  'ort-wasm-simd-threaded.wasm',
  'ort-wasm-simd-threaded.mjs',
] as const;

function onnxWasmAssets(): Plugin {
  return {
    name: 'pure-onnx-wasm-assets',
    enforce: 'pre',
    transform(code, id) {
      if (!id.includes('/node_modules/@huggingface/transformers/')
        && !id.includes('/node_modules/onnxruntime-web/')) return;
      if (!code.includes('ort-wasm-simd-threaded')) return;
      // Collapse 10 replaceAll calls into 2 regex passes — the main perf
      // win when this hook runs on every module from @huggingface/transformers.
      return {
        code: code
          // 1) asyncify fallback → canonical SIMD name
          .replace(/ort-wasm-simd-threaded\.asyncify\.(wasm|mjs)/g, 'ort-wasm-simd-threaded.$1')
          // 2) new URL("...", import.meta.url | void 0).href → stable path
          .replace(/new URL\((["'])ort-wasm-simd-threaded\.(wasm|mjs)["'],\s*(?:import\.meta\.url|void 0)\)\.href/g,
            (_, q: string, ext: string) => `${q}wasm/ort-wasm-simd-threaded.${ext}${q}`),
        map: null,
      };
    },
    configResolved(config: ResolvedConfig) {
      ORT_WASM_DIR = dirname(require.resolve('onnxruntime-web/ort-wasm-simd-threaded.wasm'));
      ORT_OUTPUT_DIR = config.build.outDir.startsWith('/')
        ? config.build.outDir
        : join(config.root, config.build.outDir);
    },
    configureServer(server) {
      server.middlewares.use('/wasm', (req, res, next) => {
        const name = (req.url ?? '').split('?')[0].split('/').filter(Boolean).pop() ?? '';
        if (!ORT_WASM_FILES.includes(name as typeof ORT_WASM_FILES[number])) {
          next();
          return;
        }
        const source = join(ORT_WASM_DIR, name);
        if (!existsSync(source)) {
          next();
          return;
        }
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Content-Type', name.endsWith('.wasm') ? 'application/wasm' : 'text/javascript');
        createReadStream(source).pipe(res);
      });
    },
    generateBundle() {
      for (const name of ORT_WASM_FILES) {
        this.emitFile({ type: 'asset', fileName: `wasm/${name}`, source: readFileSync(join(ORT_WASM_DIR, name)) });
      }
    },
    writeBundle() {
      // Rollup's static new URL(import.meta.url) analysis emits the unused
      // asyncify fallback after generateBundle. The runtime module explicitly
      // points Transformers.js at the standard SIMD assets above, so remove
      // only that unreferenced fallback after all assets have been written.
      const outputDirs = [ORT_OUTPUT_DIR, join(ORT_OUTPUT_DIR, 'assets')]
        .filter((dir) => existsSync(dir));

      // Cache directory listings and file contents to avoid redundant I/O
      // (same script is read multiple times when several hashed WASM files
      // reference it).
      const dirEntries = new Map<string, string[]>();
      const readDir = (dir: string) => {
        let e = dirEntries.get(dir);
        if (!e) { e = readdirSync(dir); dirEntries.set(dir, e); }
        return e;
      };
      const fileCache = new Map<string, string>();
      const readFile = (f: string) => {
        let c = fileCache.get(f);
        if (c === undefined) { c = readFileSync(f, 'utf8'); fileCache.set(f, c); }
        return c;
      };

      const outputScripts = outputDirs.flatMap((dir) =>
        readDir(dir)
          .filter((fileName) => /\.(?:m?js)$/.test(fileName))
          .map((fileName) => join(dir, fileName)),
      );
      for (const dir of outputDirs) {
        for (const fileName of readDir(dir)) {
          const isUnusedFallback = /^ort-wasm-.*\.asyncify\./.test(fileName);
          const isHashedStandard = /^ort-wasm-simd-threaded-[A-Za-z0-9_-]+\.wasm$/.test(fileName);
          if (!isUnusedFallback && !isHashedStandard) continue;
          if (isHashedStandard) {
            for (const script of outputScripts) {
              const source = readFile(script);
              if (!source.includes(fileName)) continue;
              const updated = source.replaceAll(fileName, 'wasm/ort-wasm-simd-threaded.wasm');
              writeFileSync(script, updated);
              fileCache.set(script, updated);
            }
          }
          const referenced = outputScripts.some((script) =>
            readFile(script).includes(fileName));
          if (!referenced) unlinkSync(join(dir, fileName));
        }
      }
    },
  };
}

// PlantUML's Graphviz layout (viz-global.js) publishes the global `Viz` and
// must be loaded as a CLASSIC script before the engine runs (see
// src/ui/plantumlDiagram.ts). Serving it from the app — node_modules in dev,
// an emitted asset in the build — is what keeps PlantUML rendering off the
// network entirely; a CDN copy would re-create the blank-diagram failure this
// app must never have.
const PLANTUML_VIZ_SCRIPT = 'viz-global.js';
const PLANTUML_ASSET_ROUTE = '/plantuml/';

function plantumlAssets(): Plugin {
  const readVizScript = (): string => readFileSync(require.resolve('@plantuml/core/viz-global.js'), 'utf8');
  return {
    name: 'pure-plantuml-assets',
    enforce: 'pre',
    configureServer(server) {
      server.middlewares.use(PLANTUML_ASSET_ROUTE, (req, res, next) => {
        const name = (req.url ?? '').split('?')[0].replace(/^\//, '');
        if (name !== PLANTUML_VIZ_SCRIPT) {
          next();
          return;
        }
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Content-Type', 'text/javascript');
        res.end(readVizScript());
      });
    },
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: `plantuml/${PLANTUML_VIZ_SCRIPT}`,
        source: readVizScript(),
      });
    },
  };
}

const plugins = [onnxWasmAssets(), plantumlAssets()];

export default defineConfig({
  plugins,
  define: {
    __APP_VERSION__: JSON.stringify(APP_VERSION),
    __BUILD_INFO__: JSON.stringify(BUILD_INFO),
  },
  clearScreen: false,
  // See LAZY_DIAGRAM_DEPS above.
  optimizeDeps: {
    include: LAZY_DIAGRAM_DEPS,
  },
  server: {
    port: 1420,
    strictPort: true,
  },
  envPrefix: ['VITE_', 'TAURI_ENV_*'],
  build: {
    // Transformers.js 4 uses BigInt64Array and bigint literals in its browser
    // runtime. Safari 13 cannot parse those modules; Safari 14 is the first
    // macOS WebKit target that matches the dependency's actual baseline.
    target: process.env.TAURI_ENV_PLATFORM === 'windows' ? 'chrome105' : 'safari14',
    minify: !process.env.TAURI_ENV_DEBUG,
    sourcemap: !!process.env.TAURI_ENV_DEBUG,
    // Known lazy boundaries sit just under 700KB minified: mermaid's upstream
    // parser (~688KB) and the single echarts+zrender vendor chunk (~690KB,
    // merged deliberately — see manualChunks above for why it must not be
    // split) — and the PlantUML engine + Graphviz layout is a deliberately
    // large ~5.8MB chunk that only a ```puml block ever pulls in. Keep the
    // threshold above all of them so the warning stays meaningful for eager
    // chunks, which are much smaller.
    chunkSizeWarningLimit: 6000,
    rollupOptions: {
      // Suppress intentional node:* externalization warnings — conventions.ts
      // and backgroundCommand.ts use dynamic import / guarded require inside
      // try-catch so browser builds safely skip them.  See source-file comments
      // for the full browser-safety rationale.
      onwarn(warning, warn) {
        if (warning.message?.includes('has been externalized for browser compatibility')) return;
        warn(warning);
      },
      // The PlantUML sibling bundles (themes / emoji / openiconic) are IIFEs
      // whose entire job is registering their data on a window global — and
      // @plantuml/core's package.json declares every file except
      // viz-global.js as side-effect-free. Without this, a production build is
      // free to tree-shake a lazily imported bundle down to nothing, and
      // `!theme` / emoji diagrams would silently lose their data (dev never
      // shows it: the dev server pre-bundles those files as-is).
      treeshake: {
        moduleSideEffects(id: string) {
          return id.includes('@plantuml/core') ? true : null;
        },
      },
      output: {
        manualChunks(id) {
          const normalizedId = id.replaceAll('\\\\', '/');
          if (!normalizedId.includes('/node_modules/')) return undefined;

          // Keep the initial app chunk focused on application code. These
          // libraries are either used by the markdown renderer or only after a
          // diagram/chart is requested, so stable vendor boundaries improve
          // cache reuse and prevent unrelated UI changes from invalidating
          // them.
          //
          // echarts + zrender must stay ONE chunk. echarts' own module graph
          // has cycles (core ⇄ export/util ⇄ components ⇄ chart helpers), and
          // slicing those groups into separate chunks turned them into
          // cross-chunk evaluation cycles: a component install ran before the
          // vendor binding it reads was initialized, so every chart died with
          // "Cannot access 'X' before initialization" (Node importing the
          // built echartsChart chunk reproduced it verbatim). In one chunk
          // Rollup orders the whole graph itself — the same shape dev gets
          // from optimizeDeps pre-bundling echarts as a single file, which is
          // why dev never showed this. The chunk stays lazy: it is only
          // reached via import('./echartsChart') from markdown.ts, and the
          // per-chart split never paid off anyway — echarts.use() in
          // echartsChart.ts pulls every registered chart into the graph at
          // once, so all slices always loaded together.
          if (normalizedId.includes('/zrender/') || normalizedId.includes('/echarts/')) return 'echarts-vendor';
          if (normalizedId.includes('/@anthropic-ai/sdk/') || normalizedId.includes('/openai/')) {
            return 'llm-vendor';
          }
          if (normalizedId.includes('/@tauri-apps/')) return 'tauri-vendor';
          if (normalizedId.includes('/marked/') || normalizedId.includes('/dompurify/')) {
            return 'markdown-vendor';
          }
          if (normalizedId.includes('/@huggingface/transformers/')) return 'transformers-runtime';
          // The TeaVM PlantUML engine + Graphviz layout stay in one lazy
          // chunk, reached only by import('./plantumlDiagram') from
          // markdown.ts — same reasoning as echarts: one chunk keeps the
          // engine's own module ordering intact, and nothing loads it until a
          // ```puml block actually appears. The data bundles the engine pulls
          // in on demand (themes / emoji / openiconic, ~2MB of sprite tables)
          // are excluded so they keep their own chunks: a diagram that never
          // uses emoji never parses them.
          if (normalizedId.includes('/@plantuml/core/')) {
            return /\/@plantuml\/core\/(?:themes|emoji|openiconic)\.js$/.test(normalizedId)
              ? undefined
              : 'plantuml-engine';
          }
          if (normalizedId.includes('/@mermaid-js/parser/')) return 'mermaid-parser';
          if (normalizedId.includes('/onnxruntime-web/')) return 'onnxruntime-web';
          if (normalizedId.includes('/lottie-web/')) return 'lottie-vendor';
          if (normalizedId.includes('/katex/')) return 'katex';
          if (normalizedId.includes('/highlight.js/')) return 'highlight';
          return undefined;
        },
      },
    },
  },
});
