// src/ui/lottiePlayer.ts
// 对话内 Lottie 矢量动画（.lot / .lottie）播放：模型输出 `![](anim.lot)` 或
// write_file 落盘的动画文件要在气泡里直接播起来，而不是破图。`.lot` 是 IANA
// 注册的 Lottie JSON 扩展名（video/lottie+json）；`.lottie` 是 dotLottie zip
// 包。播放器按需动态加载 lottie-web 的 light 构建（只有 SVG 渲染器），不进
// 首屏包；同一份动画数据按 src 缓存，流式渲染每拍重建 DOM 时不重复解析。
// 动画离开视口暂停、节点被移除即销毁，避免长会话里一堆后台 rAF 常驻。

import { assetUrlFor } from './assetUrl';
import { resolvePathForOpen } from './pathLink';
import { isTauriRuntime, tauriInvoke } from '../shared/tauri';
import { t } from '../shared/i18n';
import type { AnimationItem } from 'lottie-web';

type LottieAnimationData = Record<string, unknown>;

interface LottieRuntime {
  loadAnimation(options: Record<string, unknown>): AnimationItem;
}

const LOTTIE_EXT = /\.(?:lot|lottie)$/i;
const LOTTIE_DATA_MIME = /^data:(?:video\/lottie\+json|application\/zip\+dotlottie|application\/json)(?:;|,)/i;
const FETCH_TIMEOUT_MS = 15000;
const DATA_CACHE_MAX = 16;

const dataCache = new Map<string, Promise<LottieAnimationData>>();
let runtimePromise: Promise<LottieRuntime> | null = null;

/** 路径或 data URL 是否指向 Lottie 动画（按扩展名 / 注册 MIME 判定）。 */
export function isLottieSource(src: string): boolean {
  const raw = (src ?? '').trim();
  if (!raw) return false;
  if (LOTTIE_DATA_MIME.test(raw)) return true;
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw) && !/^https?:|^blob:/i.test(raw)) return false;
  const path = raw.split(/[?#]/)[0];
  return LOTTIE_EXT.test(path);
}

function loadLottieRuntime(): Promise<LottieRuntime> {
  if (!runtimePromise) {
    runtimePromise = import('lottie-web/build/player/lottie_light')
      .then((mod) => ((mod as { default?: LottieRuntime }).default ?? (mod as unknown as LottieRuntime)))
      .catch((err) => {
        runtimePromise = null;
        throw err;
      });
  }
  return runtimePromise;
}

function decodeDataUrl(src: string): Uint8Array {
  const match = /^data:([^,]*?),(.*)$/s.exec(src);
  if (!match) throw new Error('invalid data URL');
  const header = match[1];
  const body = match[2];
  if (/;base64(?:;|$)/i.test(header)) {
    const bin = atob(body.replace(/\s+/g, ''));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  return new TextEncoder().encode(decodeURIComponent(body));
}

async function fetchBytes(target: string): Promise<Uint8Array> {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS) : null;
  try {
    const res = await fetch(target, controller ? { signal: controller.signal } : undefined);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function readSourceBytes(src: string): Promise<Uint8Array> {
  if (src.startsWith('data:')) return decodeDataUrl(src);
  if (/^(https?:|blob:)/i.test(src)) return fetchBytes(src);
  const resolved = resolvePathForOpen(src);
  let lastError: unknown = null;
  // 本机绝对路径先整成 asset:// 按字节取（dotLottie 是 zip 二进制，只能走字节）。
  const target = assetUrlFor(resolved);
  if (target !== resolved) {
    try {
      return await fetchBytes(target);
    } catch (err) {
      lastError = err;
    }
  }
  // asset fetch 取不到（浏览器 dev / CSP 受限）时退回 Tauri read_file 文本读，
  // JSON 形状的 .lot 仍可播。
  if (isTauriRuntime()) {
    const idx = Math.max(resolved.lastIndexOf('/'), resolved.lastIndexOf('\\'));
    if (idx > 0) {
      try {
        const text = await tauriInvoke<string>('read_file', { workspace: resolved.slice(0, idx), path: resolved });
        return new TextEncoder().encode(text);
      } catch (err) {
        if (!lastError) lastError = err;
      }
    }
  }
  if (lastError) throw lastError instanceof Error ? lastError : new Error(String(lastError));
  return fetchBytes(resolved);
}

function isLottieData(value: unknown): value is LottieAnimationData {
  return !!value && typeof value === 'object' && Array.isArray((value as { layers?: unknown }).layers);
}

async function parseAnimationJson(text: string): Promise<LottieAnimationData> {
  const data: unknown = JSON.parse(text.replace(/^\uFEFF/, ''));
  if (!isLottieData(data)) throw new Error('not a Lottie animation');
  return data;
}

async function parseDotLottie(bytes: Uint8Array): Promise<LottieAnimationData> {
  const { default: JSZip } = await import('jszip');
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  const zip = await JSZip.loadAsync(buffer);
  const names = Object.keys(zip.files);
  const jsonNames = names
    .filter((name) => /\.json$/i.test(name) && !/(^|\/)manifest\.json$/i.test(name))
    .sort((a, b) => {
      const rank = (n: string): number => (/^a\//i.test(n) || /^animations\//i.test(n) ? 0 : 1);
      return rank(a) - rank(b);
    });
  let data: LottieAnimationData | null = null;
  for (const name of jsonNames) {
    try {
      data = await parseAnimationJson(await zip.file(name)!.async('string'));
      break;
    } catch {
      /* try next json in the package */
    }
  }
  if (!data) throw new Error('dotLottie has no readable animation');
  // dotLottie 把图片资源放在 i/ 下，动画 JSON 里的 assets[].p 指相对路径。
  // 就地改成 data URL，播放器无需再知道 zip 内部路径。
  const images = new Map<string, string>();
  for (const name of names) {
    if (!/^i\//i.test(name) || zip.files[name].dir) continue;
    const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase();
    const mime = ext === 'webp' ? 'image/webp' : ext === 'svg' ? 'image/svg+xml' : ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : 'image/png';
    const b64 = await zip.files[name].async('base64');
    images.set(name.split('/').pop() ?? name, `data:${mime};base64,${b64}`);
  }
  const assets = (data as { assets?: Array<{ p?: unknown; u?: unknown }> }).assets;
  if (Array.isArray(assets) && images.size > 0) {
    for (const asset of assets) {
      if (typeof asset.p !== 'string') continue;
      const dataUrl = images.get(asset.p.split(/[\\/]/).pop() ?? asset.p);
      if (!dataUrl) continue;
      asset.p = dataUrl;
      asset.u = '';
    }
  }
  return data;
}

async function loadLottieData(src: string): Promise<LottieAnimationData> {
  const key = src;
  const cached = dataCache.get(key);
  if (cached) return cached;
  const task = (async () => {
    const bytes = await readSourceBytes(src);
    if (bytes.length >= 2 && bytes[0] === 0x50 && bytes[1] === 0x4b) return parseDotLottie(bytes);
    return parseAnimationJson(new TextDecoder('utf-8').decode(bytes));
  })();
  dataCache.set(key, task);
  task.catch(() => {
    if (dataCache.get(key) === task) dataCache.delete(key);
  });
  while (dataCache.size > DATA_CACHE_MAX) {
    const oldest = dataCache.keys().next().value;
    if (oldest === undefined) break;
    dataCache.delete(oldest);
  }
  return task;
}

interface MountedLottie {
  host: HTMLElement;
  anim: AnimationItem;
  autoplay: boolean;
}

const mounted = new Set<MountedLottie>();
let visibilityObserver: IntersectionObserver | null = null;

function trackMounted(host: HTMLElement, anim: AnimationItem, autoplay: boolean): void {
  const entry: MountedLottie = { host, anim, autoplay };
  mounted.add(entry);
  if (typeof IntersectionObserver !== 'function') return;
  if (!visibilityObserver) {
    visibilityObserver = new IntersectionObserver((entries) => {
      for (const e of entries) {
        for (const item of mounted) {
          if (item.host !== e.target) continue;
          if (!item.host.isConnected) {
            item.anim.destroy();
            visibilityObserver?.unobserve(item.host);
            mounted.delete(item);
          } else if (e.isIntersecting) {
            if (item.autoplay) item.anim.play();
          } else {
            item.anim.pause();
          }
          break;
        }
      }
    }, { rootMargin: '120px' });
  }
  visibilityObserver.observe(host);
}

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** 在 host 内播放 src 指向的 Lottie 动画。失败时落一个可见的错误态，不抛。 */
export async function mountLottie(host: HTMLElement, src: string): Promise<void> {
  if (!src || host.dataset.lottieMounted) return;
  host.dataset.lottieMounted = 'pending';
  try {
    const [data, mod] = await Promise.all([loadLottieData(src), loadLottieRuntime()]);
    if (!host.isConnected) {
      delete host.dataset.lottieMounted;
      return;
    }
    const width = Number(data.w);
    const height = Number(data.h);
    if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
      host.style.aspectRatio = `${width} / ${height}`;
    }
    const autoplay = !prefersReducedMotion();
    const anim = mod.loadAnimation({
      container: host,
      renderer: 'svg',
      loop: true,
      autoplay,
      animationData: data,
      rendererSettings: { preserveAspectRatio: 'xMidYMid meet', progressiveLoad: true },
    });
    if (!autoplay) anim.addEventListener('DOMLoaded', () => anim.goToAndStop(0, true));
    host.dataset.lottieMounted = 'true';
    host.classList.remove('md-lottie-error');
    trackMounted(host, anim, autoplay);
  } catch (err) {
    delete host.dataset.lottieMounted;
    host.classList.add('md-lottie-error');
    const detail = err instanceof Error ? err.message : String(err);
    host.textContent = t('lottie.loadFailed');
    host.title = detail;
    if (typeof console !== 'undefined') console.debug('[lottie] load failed:', src, err);
  }
}

/** 挂载 root 下所有未挂载的 `.md-lottie` 占位节点（幂等，流式每拍可重跑）。 */
export function mountLottieNodes(root: ParentNode): void {
  const hosts = root instanceof HTMLElement && root.matches('.md-lottie')
    ? [root]
    : Array.from(root.querySelectorAll<HTMLElement>('.md-lottie'));
  for (const host of hosts) {
    if (host.dataset.lottieMounted) continue;
    const src = host.getAttribute('data-lottie-src')
      || host.closest<HTMLElement>('.md-lottie-wrap')?.getAttribute('data-lottie-src')
      || '';
    if (src) void mountLottie(host, src);
  }
}
