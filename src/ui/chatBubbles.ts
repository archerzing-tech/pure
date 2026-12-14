// Bubble copy/select helpers + tool-call buffer parsing + pending-row
// resolution — extracted from chat.ts (2026-12-14 clean-up). Pure DOM helpers
// with no ChatController state; chat.ts re-exports the public names so
// existing importers (main.ts, toolRow.ts, tests) keep their paths.

import { assetUrlFor } from './assetUrl';
import { copyTextToClipboard } from '../shared/clipboard';
import { showToast } from '../shared/toast';
import { t } from '../shared/i18n';
import type { MessageImage } from '../shared/types';

// Parse a tool-call buffer into { name?, args? }. Two formats occur in practice:
// 1. The { name, arguments } wrapper some adapters emit (arguments either a
//    pre-parsed object or a JSON string).
// 2. RAW function-arguments JSON ({"query": "..."}) — the engine forwards
//    tc.function.arguments / chunk.arguments verbatim, which is exactly this
//    format. Without the fallback every tool row rendered with empty args: two
//    parallel web_search calls then looked like ONE duplicated search instead
//    of two queries (see the "两个 web Search 同时出现" report).
export function assistantBubbleTextForCopy(bubble: HTMLElement): string {
  const clone = bubble.cloneNode(true) as HTMLElement;
  clone.querySelectorAll('button, .svg-slot, .chart-slot, .mermaid-slot, .puml-slot').forEach((el) => el.remove());
  return (clone.innerText || clone.textContent || '').trim();
}

export function shouldCopyAssistantBubbleTarget(target: EventTarget | null): boolean {
  if (!target || typeof (target as { closest?: unknown }).closest !== 'function') return true;
  return !(target as Element).closest('button, a, [role="button"], .svg-target, .chart-target, .mermaid-target, .md-img-wrap');
}

export async function copyAssistantBubbleText(
  text: string,
  copy: (value: string) => Promise<boolean> = copyTextToClipboard,
  toast: (message: string) => void = showToast,
): Promise<boolean> {
  if (!text) return false;
  const copied = await copy(text);
  toast(copied ? t('assistant.copied') : t('assistant.copyFailed'));
  return copied;
}

export function bindAssistantBubbleCopy(bubble: HTMLElement): void {
  if (bubble.dataset.assistantCopyBound === '1') return;
  bubble.dataset.assistantCopyBound = '1';
  bubble.addEventListener('dblclick', async (event) => {
    if (!shouldCopyAssistantBubbleTarget(event.target)) return;
    const text = assistantBubbleTextForCopy(bubble);
    if (!text) return;
    void copyAssistantBubbleText(text);
  });
}

/** Double-click a user bubble to select ALL of its text at once. User messages
 * are raw text (a browser double-click would only select one word), so this
 * mirrors the assistant copy shortcut: live bubbles (addBubble) and restored
 * bubbles (main.ts session replay) both bind it. */
export function bindUserBubbleSelectAll(bubble: HTMLElement): void {
  if (bubble.dataset.userSelectAllBound === '1') return;
  bubble.dataset.userSelectAllBound = '1';
  bubble.addEventListener('dblclick', (event) => {
    // Keep linkified paths (and any future interactive children) clickable.
    const target = event.target as Element | null;
    if (target?.closest?.('a, button, [role="button"]')) return;
    const range = document.createRange();
    range.selectNodeContents(bubble);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
  });
}

// The currently open viewer's close function. Replacing a viewer must first
// run the previous close, otherwise its document keydown listener (and the
// closure over the detached overlay) would leak on every double-open.
let userImageViewerClose: (() => void) | null = null;

export function openUserImageViewer(image: MessageImage, alt = image.name || '上传图片'): void {
  userImageViewerClose?.();
  userImageViewerClose = null;
  const overlay = document.createElement('div');
  overlay.className = 'user-image-viewer';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-label', alt);
  const img = document.createElement('img');
  img.src = image.dataUrl;
  img.alt = alt;
  img.className = 'user-image-viewer-img';
  img.decoding = 'async';
  const onKeydown = (event: KeyboardEvent) => {
    if (event.key === 'Escape') close();
  };
  const close = () => {
    overlay.remove();
    document.removeEventListener('keydown', onKeydown);
    if (userImageViewerClose === close) userImageViewerClose = null;
  };
  overlay.addEventListener('click', (event) => {
    if (event.target === overlay) close();
  });
  overlay.appendChild(img);
  document.body.appendChild(overlay);
  userImageViewerClose = close;
  document.addEventListener('keydown', onKeydown);
}

export function renderUserImageAttachments(bubble: HTMLElement, images: MessageImage[]): void {
  if (!images.length) return;
  const gallery = document.createElement('div');
  gallery.className = 'user-image-attachments';
  for (const image of images) {
    // src 优先走盘上路径的 asset URL（2026-11-19 run7 判例）：read_file 截图
    // 的 data: URL 单张 1.7MB 字符串直接住进 DOM 属性，十余张 = 十几 MB 常驻
    // 直播转录，WKWebView 合成器弃画（「渲染一半」+滚动空白+窗口卡死三连）。
    // asset src 只有几十字节；loading=lazy 让离屏图不解码；双击放大查看器
    // 仍取 dataUrl（有 path 时放大器也走 asset）。无 path（纯内存图）回落
    // dataUrl 原行为。
    const src = image.path ? assetUrlFor(image.path) : image.dataUrl;
    if (!src) continue;
    const img = document.createElement('img');
    img.className = 'user-image-thumb';
    // P2-3：固有尺寸现在记在消息里。缩略图格子本身是固定 96px，属性不改变
    // 当前布局，但把比例信息交给浏览器——字号/样式改动、以及双击放大那一层
    // 都不必等解码才知道图有多大。
    if (image.width && image.height) {
      img.width = image.width;
      img.height = image.height;
    }
    img.src = src;
    img.alt = image.name || '上传图片';
    img.decoding = 'async';
    img.loading = 'lazy';
    img.title = '双击放大';
    img.addEventListener('dblclick', (event) => {
      event.stopPropagation();
      openUserImageViewer(image, img.alt);
    });
    gallery.appendChild(img);
  }
  if (gallery.children.length > 0) bubble.appendChild(gallery);
}

export function parseToolCallBuffer(buf: string | undefined): { name?: string; args?: Record<string, unknown> } {
  const trimmed = (buf ?? '').trim();
  if (!trimmed) return {};
  let parsed: any;
  try { parsed = JSON.parse(trimmed); } catch { return {}; }
  if (!parsed || typeof parsed !== 'object') return {};
  const name = typeof parsed.name === 'string' ? parsed.name : undefined;
  let args: Record<string, unknown> | undefined;
  if (parsed.arguments && typeof parsed.arguments === 'object') {
    args = parsed.arguments as Record<string, unknown>;
  } else if (typeof parsed.arguments === 'string') {
    try { args = JSON.parse(parsed.arguments) as Record<string, unknown>; } catch { args = undefined; }
  } else if (!('arguments' in parsed) && !name) {
    // Raw arguments object (no wrapper keys): treat the whole parsed object as
    // the args. The `!name` guard keeps a name-only payload from being misread
    // as args.
    args = parsed as Record<string, unknown>;
  }
  return { name, args };
}

// ── Scroll & status-bubble helpers ──
// Pinned-to-bottom tracking and rAF-coalesced auto-scroll live in scrollPin.ts
// (shared with main.ts session restore). The reason it is coalesced: tokens /
// streamed command lines / reasoning deltas can arrive many times per frame,
// and each direct scrollTop write reads scrollHeight (a forced layout on the
// WHOLE transcript — all bubbles, code blocks, SVGs), so per-event scrolling
// is the classic long-transcript stutter. One rAF-scheduled scroll per frame
// caps the cost at the display refresh rate.
// Why not a px threshold for pinning? The old approach (scroll only when
// scrollHeight - scrollTop - clientHeight < 120) broke the moment a single
// markdown render grew the transcript by more than the threshold in one step
// — e.g. diffStreaming landing a complete fenced code block in one throttled
// pass, or renderMarkdown replacing the bubble on Completed. The distance
// from bottom then exceeded the threshold and auto-scroll silently stopped
// even though the user never scrolled up, leaving the scrollbar stuck above
// the newest content.


// Plain-chat-mode tool lists: web tools (gated by the toolBrowser toggle) +
// sys_info (always callable without a workspace — the Rust backend ignores
// the workspace field), so the LLM can't generate a function call the hybrid
// adapter will then reject. Schemas come from TauriToolAdapter — single
// source of truth, no drift on field changes.
