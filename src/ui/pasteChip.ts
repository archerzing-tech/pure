// src/ui/pasteChip.ts
// Paste handling for content the textarea should not swallow:
//   • TEXT pastes > PASTE_FILE_THRESHOLD chars → saved to the user-selected
//     session workspace when one is already chosen, otherwise to the app
//     workspace (~/.pure/workspace/<session-id>/), named pure-<timestamp>.txt,
//     and shown as a file chip.
//   • IMAGE pastes (screenshots, copied pictures) → saved the same way and
//     shown as a THUMBNAIL chip (a textarea can't hold an image at all).
// Double-clicking a chip opens a fullscreen viewer (text in a <pre>, images
// rendered). On send the attachments ride along with the typed text (see
// composeMessageWithAttachments, used by main.ts doSend).

import { formatBytes } from '../shared/format';
import { isTauriRuntime, loadTauriCore } from '../shared/tauri';
import { t } from '../shared/i18n';
import { showToast } from '../shared/toast';
import { copyTextToClipboard } from '../shared/clipboard';
import type { MessageImage } from '../shared/types';

export interface PasteAttachment {
  id: string;
  name: string;
  /** Bytes for files/images; character count for text (what the chip shows). */
  size: number;
  /** Text content ('text' kind); '' for images and binary files. */
  content: string;
  /** Absolute tmp path when persisted to disk ('' in browser/dev mode). */
  path: string;
  kind: 'text' | 'image' | 'doc' | 'binary';
  /** data: URL for image thumbnails/viewer ('' for text/binary). */
  dataUrl: string;
  mime?: string;
  truncated?: boolean;
  /** Dropped files open with one click; pasted chips keep their double-click behavior. */
  openOnClick?: boolean;
  /** P2-3：图像本身（dataUrl 那一份）的固有像素尺寸；未知时缺省。 */
  width?: number;
  height?: number;
}

export interface DroppedFileRecord {
  name: string;
  path: string;
  size: number;
  kind: 'text' | 'image' | 'doc' | 'binary';
  content: string;
  dataUrl: string;
  mime: string;
  truncated?: boolean;
  isDirectory?: boolean;
}

/** Text longer than this becomes a file chip instead of text
 * (800 characters — up to that the textarea handles it inline). */
export const PASTE_FILE_THRESHOLD = 800;
export const LONG_TEXT_MEMORY_FALLBACK_LIMIT = 4 * 1024 * 1024;
/** 折叠态最多展示的附件 chip 数；再多就收进「+N」开关，避免输入框被撑高
 *  （2026-12-26 用户反馈：一次贴入多个文档后输入窗口被撑得很大）。 */
export const COLLAPSED_VISIBLE_CHIPS = 2;

/** Images larger than this are rejected (bounds memory + the base64 IPC). */
const MAX_IMAGE_BYTES = 25 * 1024 * 1024;

/** Cap for the image payload that rides into the model context and the
 * persisted session snapshot: ~2 megapixels. A 12MP phone photo becomes
 * ~1630×1225, cutting the base64 payload ~6× while staying sharp on screen.
 * The on-disk tmp copy (Tauri) keeps the original bytes untouched. */
export const MAX_IMAGE_PIXELS = 2 * 1024 * 1024;

/** P0-4（2026-11-13 性能审计）：快照 transcript/events 侧缩略图预算（~0.5MP，
 *  约 800×600）。回放气泡宽几百 px，这个分辨率视觉无感；modelContext 里的
 *  原图 dataUrl（vision 真输入）不在此预算内，仍走 MAX_IMAGE_PIXELS。 */
export const THUMB_IMAGE_PIXELS = 512 * 1024;

/** Raster formats we can downscale losslessly-ish; SVG stays vector, GIF keeps
 * its animation, BMP is too rare to bother re-encoding. */
const RASTER_IMAGE_DATA_URL = /^data:image\/(?:png|jpe?g|webp)(?:;|,)/i;

// ── Upload limits (attach / drop / import) ──
// Only text (code, logs, csv…), images, and document files (pdf/doc/docx/…)
// may be attached. Archives and other binary payloads are rejected outright —
// the agent can't read them and they only bloat the session tmp dir. Per-batch
// count and per-file byte caps keep the composer + IPC sane.
const MAX_ATTACHMENTS = 10;
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

/** Document-class extensions allowed to attach (kept as chips, not parsed). */
const DOC_EXTENSIONS = new Set(['pdf', 'doc', 'docx', 'rtf', 'xls', 'xlsx', 'ppt', 'pptx', 'odt']);

/** True when `name`'s extension is a document-class file. */
export function isDocFileName(name: string): boolean {
  return DOC_EXTENSIONS.has((name.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? ''));
}

/** Viewer display cap — keeps a 50MB log from freezing the webview. */
const VIEWER_MAX_CHARS = 2_000_000;

const FILE_ICON_SVG =
  '<svg class="paste-chip-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">' +
  '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>' +
  '<polyline points="14 2 14 8 20 8"/>' +
  '<line x1="9" y1="13" x2="15" y2="13"/><line x1="9" y1="17" x2="13" y2="17"/></svg>';

const CLOSE_ICON_SVG =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">' +
  '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>';

const COPY_ICON_SVG =
  '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
  '<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';

/** Timestamp used in paste filenames (second granularity is fine — a random
 * suffix is appended by the caller to disambiguate same-second pastes). */
function pasteStamp(): string {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-');
}

/** Local-time stamp for pure-paste filenames: YYYYMMDD-HHMMSS. */
export function pureStamp(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/**
 * Canonical filename for saved long text: pure-<timestamp>-<rand>.txt.
 * The random suffix keeps two saves inside the same second from colliding
 * on disk (the second write would otherwise overwrite the first).
 */
export function purePasteName(): string {
  // 8 base36 chars: a 4-char suffix has only ~1.7M combinations, and 50
  // same-second saves collide ~0.07% of the time (observed in full-suite runs).
  const rand = Math.random().toString(36).slice(2, 10);
  return `pure-${pureStamp()}-${rand}.txt`;
}

/** Extension for an image MIME type (.png / .jpg / .gif / .webp / …). */
export function imageExtOf(mime: string): string {
  const m = /^image\/([a-z0-9.+-]+)/i.exec(mime);
  const raw = m ? m[1].toLowerCase() : '';
  if (raw === 'jpeg') return 'jpg';
  // 'svg+xml' and friends → the primary subtype ('svg').
  return raw.split('+')[0] || 'png';
}

/** Pick a compact visual marker for a dropped file without trusting its name as HTML. */
export function fileIconOf(name: string, kind: PasteAttachment['kind']): string {
  if (kind === 'image') return '🖼️';
  const ext = name.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? '';
  if (ext === 'pdf') return '📕';
  if (['zip', 'gz', 'tar', 'rar', '7z'].includes(ext)) return '🗜️';
  if (['xls', 'xlsx', 'csv', 'tsv'].includes(ext)) return '📊';
  if (['doc', 'docx', 'rtf', 'md'].includes(ext)) return '📝';
  if (['js', 'ts', 'jsx', 'tsx', 'py', 'rs', 'go', 'java', 'c', 'cpp', 'h', 'css', 'html', 'json', 'xml', 'sh', 'sql'].includes(ext)) return '💻';
  if (kind === 'binary') return '📦';
  return '📄';
}

const EYE_ICON_SVG =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>';

/** Minimal shape of a persisted attachment (transcript cards). */
export interface StoredAttachmentLike {
  name: string;
  path: string;
  size: number;
  kind: PasteAttachment['kind'];
}

function attachmentKindLabel(kind: PasteAttachment['kind']): string {
  return t(`paste.kind.${kind}`) || '文件';
}

/**
 * Shared transcript attachment card: icon tile + name + "kind · size" meta
 * line + view hint. Used by BOTH the live send path (chat.ts) and the session
 * restore path (main.ts) so a reloaded transcript renders identical cards.
 */
export function renderAttachmentCard(attachment: StoredAttachmentLike, onOpen: () => void): HTMLButtonElement {
  const card = document.createElement('button');
  card.type = 'button';
  card.className = `attachment-card attachment-card-${attachment.kind}`;
  card.title = `${attachment.path || t('paste.memory')}\n${t('paste.viewContent')}`;
  const icon = document.createElement('span');
  icon.className = 'attachment-card-icon';
  icon.textContent = fileIconOf(attachment.name, attachment.kind);
  icon.setAttribute('aria-hidden', 'true');
  const body = document.createElement('span');
  body.className = 'attachment-card-body';
  const name = document.createElement('span');
  name.className = 'attachment-card-name';
  name.textContent = attachment.name;
  const meta = document.createElement('span');
  meta.className = 'attachment-card-meta';
  meta.textContent = `${attachmentKindLabel(attachment.kind)} · ${formatBytes(attachment.size)}${attachment.path ? '' : ` · ${t('paste.memory')}`}`;
  body.append(name, meta);
  const eye = document.createElement('span');
  eye.className = 'attachment-card-eye';
  eye.innerHTML = EYE_ICON_SVG;
  eye.setAttribute('aria-hidden', 'true');
  card.append(icon, body, eye);
  card.setAttribute('role', 'button');
  card.tabIndex = 0;
  card.addEventListener('click', onOpen);
  card.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' || ev.key === ' ') {
      ev.preventDefault();
      onOpen();
    }
  });
  return card;
}

/** Read a pasted File as a data: URL (used for thumbnails and the viewer). */
function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error('read failed'));
    reader.readAsDataURL(file);
  });
}

/** Aspect-preserving fit: the largest dimensions within `maxPixels`. */
export function downscaleDimensions(
  width: number,
  height: number,
  maxPixels = MAX_IMAGE_PIXELS,
): { width: number; height: number } {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return { width, height };
  const pixels = width * height;
  if (pixels <= maxPixels) return { width, height };
  const scale = Math.sqrt(maxPixels / pixels);
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/** Result of one image decode: the (possibly downscaled) data URL plus the
 * INPUT image's intrinsic pixel size, which the caller records so the bubble
 * can reserve the right box before the thumbnail decodes. */
export interface ScaledImage {
  dataUrl: string;
  /** Intrinsic size of the input; 0 when the image could not be decoded. */
  width: number;
  height: number;
}

/**
 * Downscale a raster image data URL to at most ~MAX_IMAGE_PIXELS before it
 * rides into the model context / session snapshot. PNG and WebP keep their
 * (lossless) format so text screenshots stay crisp; photos are re-encoded as
 * JPEG (quality 0.85) which shrinks them dramatically. Fails OPEN: any decode
 * or canvas problem returns the original URL unchanged.
 *
 * P2-3: the decode already happens here, so the intrinsic size comes back with
 * it — measuring separately would decode every multi-MB screenshot twice.
 */
export async function scaleImageDataUrl(dataUrl: string, maxPixels = MAX_IMAGE_PIXELS): Promise<ScaledImage> {
  const unchanged: ScaledImage = { dataUrl, width: 0, height: 0 };
  if (!RASTER_IMAGE_DATA_URL.test(dataUrl)) return unchanged;
  try {
    if (typeof Image === 'undefined' || typeof document === 'undefined') return unchanged;
    const image = new Image();
    const loaded = new Promise<HTMLImageElement>((resolve, reject) => {
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error('image decode failed'));
      image.src = dataUrl;
    });
    const img = await loaded;
    const natural = { width: img.naturalWidth || img.width, height: img.naturalHeight || img.height };
    const measured = {
      width: Number.isFinite(natural.width) ? Math.round(natural.width) : 0,
      height: Number.isFinite(natural.height) ? Math.round(natural.height) : 0,
    };
    const target = downscaleDimensions(natural.width, natural.height, maxPixels);
    if (target.width >= natural.width && target.height >= natural.height) {
      return { dataUrl, ...measured };
    }
    const canvas = document.createElement('canvas');
    canvas.width = target.width;
    canvas.height = target.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return unchanged;
    ctx.drawImage(img, 0, 0, target.width, target.height);
    const mime = dataUrl.match(/^data:([^;,]+)/i)?.[1] ?? 'image/jpeg';
    const outMime = mime === 'image/png' || mime === 'image/webp' ? mime : 'image/jpeg';
    const out = canvas.toDataURL(outMime, 0.85);
    // `data:,` (empty) or an unsupported webp encode must not replace the URL.
    return out && out.startsWith('data:image/') ? { dataUrl: out, ...measured } : unchanged;
  } catch {
    return unchanged;
  }
}

export async function downscaleImageDataUrl(dataUrl: string, maxPixels = MAX_IMAGE_PIXELS): Promise<string> {
  return (await scaleImageDataUrl(dataUrl, maxPixels)).dataUrl;
}

/** Keep the chip's measured size on the attachment when the decode produced one.
 *  A failed decode leaves the fields absent, which the bubble treats as
 *  "unknown size" rather than a zero-height box. */
function applyMeasuredSize(attachment: PasteAttachment, scaled: ScaledImage): void {
  if (scaled.width > 0 && scaled.height > 0) {
    attachment.width = scaled.width;
    attachment.height = scaled.height;
  }
}

/**
 * Build the outgoing user message: the typed text followed by every pasted
 * attachment. Text attachments inline their full content after a marker;
 * image attachments reference the saved tmp file (the text-only adapters in
 * use cannot see the picture, so the path is the honest artifact).
 */
export function attachmentToMessageImage(attachment: PasteAttachment): MessageImage | null {
  if (attachment.kind !== 'image' || !attachment.dataUrl) return null;
  return {
    dataUrl: attachment.dataUrl,
    mimeType: attachment.mime || attachment.dataUrl.match(/^data:([^;,]+)/i)?.[1] || 'image/png',
    name: attachment.name,
    path: attachment.path || undefined,
    sizeBytes: attachment.size,
    ...(attachment.width && attachment.height
      ? { width: attachment.width, height: attachment.height }
      : {}),
  };
}

export function composeMessageWithAttachments(text: string, attachments: PasteAttachment[]): string {
  if (attachments.length === 0) return text;
  const parts = [text];
  for (const a of attachments) {
    if (a.kind === 'image' || a.kind === 'binary') {
      const marker = (a.kind === 'image' ? t('paste.imageMarker') : t('paste.attachmentMarker'))
        .replace('{name}', a.name)
        .replace('{size}', formatBytes(a.size));
      parts.push(a.path ? `${marker}\n${a.path}` : marker);
    } else {
      const marker = t('paste.attachmentMarker')
        .replace('{name}', a.name)
        .replace('{size}', formatBytes(a.size));
      if (a.path) {
        parts.push(`${marker}\n${a.path}\n请先用 read_file 按原样读取上面的绝对路径（这是应用保存的附件文件，路径可直接使用，不要改写成相对路径或拼接工作区前缀），再继续处理用户请求。`);
      } else {
        const fallback = a.content.slice(0, LONG_TEXT_MEMORY_FALLBACK_LIMIT);
        parts.push(`${marker}\n[浏览器开发模式内存回退，文件未成功保存]\n${fallback}`);
      }
    }
  }
  return parts.filter(p => p.trim().length > 0).join('\n\n');
}

/**
 * Owns the attachment list and the chip rows rendered into every mounted host
 * (the bottom input bar and the landing input share ONE list per session).
 */
export class PasteChipManager {
  private attachments: PasteAttachment[] = [];
  private hosts = new Map<HTMLElement, HTMLDivElement>();
  private viewerEl: HTMLDivElement | null = null;
  private getSessionId: () => string;
  private getWorkspace: () => string;
  private onChanged: () => void;
  private pendingReads = new Set<Promise<void>>();
  /** 超过折叠上限时的展开态（点击「+N」切换；clear/移除到上限内复位）。 */
  private expanded = false;

  constructor(getSessionId: () => string, onChanged: () => void = () => {}, getWorkspace: () => string = () => '') {
    this.getSessionId = getSessionId;
    this.onChanged = onChanged;
    this.getWorkspace = getWorkspace;
  }

  /** Insert a chip row as the first child of `host` (renders the shared list). */
  mount(host: HTMLElement): void {
    if (this.hosts.has(host)) return;
    const row = document.createElement('div');
    row.className = 'paste-chips';
    const list = document.createElement('div');
    list.className = 'paste-chips-list';
    row.appendChild(list);
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'paste-chips-toggle';
    toggle.hidden = true;
    toggle.addEventListener('click', (ev) => {
      ev.stopPropagation();
      this.expanded = !this.expanded;
      this.render();
    });
    row.appendChild(toggle);
    host.insertBefore(row, host.firstChild);
    this.hosts.set(host, row);
    this.render();
  }

  getAttachments(): PasteAttachment[] {
    return [...this.attachments];
  }

  /** Wait until pasted files have loaded their data URL and persisted bytes. */
  async prepareForSend(): Promise<PasteAttachment[]> {
    const pending = [...this.pendingReads];
    if (pending.length > 0) await Promise.all(pending);
    return this.getAttachments();
  }

  /** Convert directly typed long text into the same file attachment used by paste. */
  addLongText(text: string): PasteAttachment | null {
    if ([...text].length <= PASTE_FILE_THRESHOLD) return null;
    const id = `text-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const name = purePasteName();
    const attachment: PasteAttachment = { id, name, size: text.length, content: text, path: '', kind: 'text', dataUrl: '' };
    this.attachments.push(attachment);
    this.render();
    this.onChanged();
    const sessionId = this.getSessionId();
    // Capture the user-selected workspace NOW — same rationale as the session
    // id in consumePaste: the write completes asynchronously and must land in
    // the workspace that was active when the text overflowed. Empty string →
    // backend falls back to the application tmp workspace.
    const workspaceDir = this.getWorkspace().trim();
    if (isTauriRuntime()) {
      const pending = (async () => {
        try {
          const core = await loadTauriCore();
          const path = await core?.invoke<string>('save_paste_file', { sessionId, name, content: text, workspaceDir });
          if (path) { attachment.path = path; this.render(); this.onChanged(); }
        } catch (error) {
          console.error('[pure] save long text failed:', error);
        }
      })();
      this.pendingReads.add(pending);
      void pending.finally(() => this.pendingReads.delete(pending)).catch(() => {});
    }
    return attachment;
  }
  /** Whether any pasted file is waiting to be sent (enables send with no text). */
  hasAttachments(): boolean {
    return this.attachments.length > 0;
  }

  /** How many more files may be attached before the batch cap (for pre-flight
   *  checks before an expensive import — e.g. the Tauri drop path). */
  remainingSlots(): number {
    return Math.max(0, MAX_ATTACHMENTS - this.attachments.length);
  }

  remove(id: string): void {
    this.attachments = this.attachments.filter(a => a.id !== id);
    if (this.attachments.length <= COLLAPSED_VISIBLE_CHIPS) this.expanded = false;
    this.render();
    this.onChanged();
  }

  clear(): void {
    if (this.attachments.length === 0) return;
    this.attachments = [];
    this.expanded = false;
    this.render();
    this.onChanged();
  }

  /**
   * Intercept a paste on a prompt textarea. Returns true when the paste was
   * consumed (turned into a chip) — the caller must not insert it. Text wins
   * when the clipboard carries plain text; image-only payloads become chips.
   * Oversized text falls back to the file chip.
   */
  consumePaste(e: ClipboardEvent): boolean {
    // 1) 文本优先：Word/PPT 复制文字时会在纯文本之外附带图片预览（如 public.png），
    //    先判图片会把 10 来字的短文本错存成图片文件。只要剪贴板里有非空白纯文本，
    //    就按文本走；只有纯文本为空（截图、复制图片）才落到图片分支。
    const text = e.clipboardData?.getData('text') ?? '';
    if (text.trim().length > 0) {
      // 短文本交回浏览器默认粘贴（textarea 只会插入纯文本）。
      if ([...text].length <= PASTE_FILE_THRESHOLD) return false;
      // 2) Oversized text paste → file chip (sync path, disk write async).
      e.preventDefault();
      // A random suffix keeps two pastes inside the same second from colliding
      // on disk (the second save would otherwise overwrite the first).
      const id = `paste-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      const name = purePasteName();
      const att: PasteAttachment = { id, name, size: text.length, content: text, path: '', kind: 'text', dataUrl: '' };
      this.attachments.push(att);
      this.render();
      this.onChanged();
      // Capture the session id NOW — a session switch before the write completes
      // must not redirect the file into the newly-opened session's tmp dir.
      // Same for the user-selected workspace: when one is already chosen it wins
      // over the application tmp workspace; empty → backend default applies.
      const sessionId = this.getSessionId();
      const workspaceDir = this.getWorkspace().trim();
      if (isTauriRuntime()) {
        const pending = (async () => {
          try {
            const core = await loadTauriCore();
            const path = await core?.invoke<string>('save_paste_file', { sessionId, name, content: text, workspaceDir });
            if (path) {
              att.path = path;
              this.render();
              this.onChanged();
            }
          } catch (err) {
            // Keep the chip (memory copy still works) — just no disk file.
            console.error('[pure] save_paste_file failed:', err);
          }
        })();
        this.pendingReads.add(pending);
        void pending.finally(() => this.pendingReads.delete(pending)).catch(() => {});
      }
      return true;
    }
    // 3) Image paste: any image/* file in the clipboard becomes a thumbnail
    // chip. No size threshold — a textarea cannot hold a picture at all.
    const images = imageFilesOf(e.clipboardData);
    if (images.length > 0) {
      e.preventDefault();
      this.handleImagePaste(images);
      return true;
    }
    return false;
  }

  /** Add files supplied by a browser drop. Tauri drops use addImportedFile after Rust copies them. */
  addDroppedFiles(files: File[]): void {
    const sessionId = this.getSessionId();
    for (const file of files) {
      const mime = file.type || mimeOfFileName(file.name);
      const kind = classifyUploadFile(file.name, mime, file.size);
      if (kind === null) {
        showToast(t('paste.uploadRejected').replace('{name}', file.name));
        continue;
      }
      if (this.attachments.length >= MAX_ATTACHMENTS) {
        showToast(t('paste.tooManyAttachments').replace('{max}', String(MAX_ATTACHMENTS)));
        break;
      }
      const id = `drop-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      const att: PasteAttachment = {
        id,
        name: file.name || 'dropped-file',
        size: file.size,
        content: '',
        path: '',
        kind,
        dataUrl: '',
        mime,
        openOnClick: true,
      };
      this.attachments.push(att);
      this.render();
      this.onChanged();
      const pending = (async () => {
        try {
          if (kind === 'image') {
            // Downscale before the payload rides into the model context / session
            // snapshot; the browser File itself is the user's original copy.
            const scaled = await scaleImageDataUrl(await readFileAsDataUrl(file));
            att.dataUrl = scaled.dataUrl;
            applyMeasuredSize(att, scaled);
          } else if (kind === 'text') {
            const raw = await file.slice(0, VIEWER_MAX_CHARS + 1).text();
            att.content = raw.slice(0, VIEWER_MAX_CHARS);
            att.truncated = file.size > VIEWER_MAX_CHARS;
          }
          this.render();
          this.onChanged();
        } catch (err) {
          console.error('[pure] dropped browser file failed:', err);
        }
      })();
      this.pendingReads.add(pending);
      void pending.finally(() => this.pendingReads.delete(pending)).catch(() => {});
    }
  }

  /** Add a file that the Tauri backend has copied into the application tmp directory. */
  addImportedFile(record: DroppedFileRecord): void {
    if (record.isDirectory) return;
    // Belt-and-suspenders: never attach a binary the Rust import rejected-or
    // classified as binary, and enforce the batch cap on the Tauri path too.
    if (record.kind === 'binary') {
      showToast(t('paste.uploadRejected').replace('{name}', record.name));
      return;
    }
    if (this.attachments.length >= MAX_ATTACHMENTS) {
      showToast(t('paste.tooManyAttachments').replace('{max}', String(MAX_ATTACHMENTS)));
      return;
    }
    const id = `drop-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const att: PasteAttachment = {
      id,
      name: record.name,
      size: record.size,
      content: record.content,
      path: record.path,
      kind: record.kind,
      dataUrl: record.dataUrl,
      mime: record.mime,
      truncated: record.truncated,
      openOnClick: true,
    };
    this.attachments.push(att);
    this.render();
    this.onChanged();
    // Cap the in-context data URL for imported images too (the Rust record
    // carries a full-resolution base64). The thumbnail renders immediately;
    // the scaled version replaces it before the send path reads attachments.
    if (record.kind === 'image' && record.dataUrl) {
      const pending = scaleImageDataUrl(record.dataUrl).then((scaled) => {
        if (scaled.dataUrl && scaled.dataUrl !== att.dataUrl) {
          att.dataUrl = scaled.dataUrl;
          this.render();
        }
        applyMeasuredSize(att, scaled);
      });
      this.pendingReads.add(pending);
      void pending.finally(() => this.pendingReads.delete(pending)).catch(() => {});
    }
  }

  /** Read pasted image files → thumbnail chip each + persist the bytes. */
  private handleImagePaste(files: File[]): void {
    const sessionId = this.getSessionId();
    for (const file of files) {
      // Bounds memory: a giant screenshot becomes a giant data URL + base64
      // IPC payload. Reject with a toast instead of silently attaching.
      if (file.size > MAX_IMAGE_BYTES) {
        showToast(t('paste.imageTooLarge'));
        continue;
      }
      const id = `paste-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      const name = `pasted-${pasteStamp()}-${id.slice(-6)}.${imageExtOf(file.type)}`;
      const att: PasteAttachment = {
        id, name, size: file.size, content: '', path: '', kind: 'image', dataUrl: '',
      };
      this.attachments.push(att);
      this.render();
      this.onChanged();
      const pending = (async () => {
        try {
          // 1) data URL drives the thumbnail, transcript preview, and vision
          // request. Downscale it so a multi-megapixel screenshot/photo does not
          // blow up the LLM context or the persisted session snapshot.
          const rawDataUrl = await readFileAsDataUrl(file);
          const scaled = await scaleImageDataUrl(rawDataUrl);
          att.dataUrl = scaled.dataUrl;
          applyMeasuredSize(att, scaled);
          this.render();
          // 2) Persist the ORIGINAL raw bytes (base64 over IPC) in Tauri mode —
          // the on-disk copy stays the user's exact image; only the in-context
          // data URL is capped.
          if (isTauriRuntime()) {
            const core = await loadTauriCore();
            const dataBase64 = rawDataUrl.slice(rawDataUrl.indexOf(',') + 1);
            const path = await core?.invoke<string>('save_paste_image', { sessionId, name, dataBase64 });
            if (path) {
              att.path = path;
              this.render();
            }
          }
        } catch (err) {
          console.error('[pure] paste image failed:', err);
        }
      })();
      this.pendingReads.add(pending);
      void pending.finally(() => this.pendingReads.delete(pending)).catch(() => {});
    }
  }

  private render(): void {
    for (const row of this.hosts.values()) {
      const list = row.querySelector<HTMLDivElement>('.paste-chips-list');
      const toggle = row.querySelector<HTMLButtonElement>('.paste-chips-toggle');
      if (!list || !toggle) continue;
      list.replaceChildren();
      row.hidden = this.attachments.length === 0;
      const overLimit = this.attachments.length > COLLAPSED_VISIBLE_CHIPS;
      const visible = overLimit && !this.expanded
        ? this.attachments.slice(0, COLLAPSED_VISIBLE_CHIPS)
        : this.attachments;
      row.classList.toggle('expanded', overLimit && this.expanded);
      row.classList.toggle('collapsible', overLimit);
      toggle.hidden = !overLimit;
      if (overLimit) {
        const label = this.expanded
          ? t('paste.collapseAttachments')
          : t('paste.showMore').replace('{n}', String(this.attachments.length - COLLAPSED_VISIBLE_CHIPS));
        toggle.textContent = label;
        toggle.title = label;
        toggle.setAttribute('aria-label', label);
        toggle.setAttribute('aria-expanded', this.expanded ? 'true' : 'false');
      }
      for (const a of visible) {
        const chip = document.createElement('div');
        chip.className = `paste-chip paste-chip-${a.kind}`;
        chip.dataset.id = a.id;
        chip.dataset.kind = a.kind;
        chip.title = `${a.path || t('paste.memory')}\n${a.openOnClick ? t('paste.clickHint') : t('paste.dblclickHint')}`;
        if (a.kind === 'image' && a.dataUrl) {
          const thumb = document.createElement('img');
          thumb.className = 'paste-chip-thumb';
          thumb.alt = '';
          thumb.src = a.dataUrl;
          thumb.decoding = 'async';
          chip.appendChild(thumb);
        } else {
          if (a.openOnClick) {
            const typeIcon = document.createElement('span');
            typeIcon.className = 'paste-chip-type-icon';
            typeIcon.textContent = fileIconOf(a.name, a.kind);
            chip.appendChild(typeIcon);
          } else {
            chip.innerHTML = FILE_ICON_SVG;
          }
        }
        const name = document.createElement('span');
        name.className = 'paste-chip-name';
        name.textContent = a.name;
        const size = document.createElement('span');
        size.className = 'paste-chip-size';
        size.textContent = formatBytes(a.size);
        const remove = document.createElement('button');
        remove.className = 'paste-chip-remove';
        remove.type = 'button';
        remove.title = t('paste.remove');
        remove.setAttribute('aria-label', t('paste.removeLabel'));
        remove.innerHTML = CLOSE_ICON_SVG;
        remove.addEventListener('click', (ev) => {
          ev.stopPropagation();
          this.remove(a.id);
        });
        chip.append(name, size, remove);
        chip.setAttribute('role', 'button');
        chip.tabIndex = 0;
        const open = () => this.openViewer(a);
        chip.addEventListener(a.openOnClick ? 'click' : 'dblclick', open);
        chip.addEventListener('keydown', (ev) => {
          if (ev.key === 'Enter' || ev.key === ' ') {
            ev.preventDefault();
            open();
          }
        });
        list.appendChild(chip);
      }
    }
  }

  openStoredAttachment(attachment: { name: string; path: string; size: number; kind: PasteAttachment['kind'] }): void {
    this.openViewer({ id: `stored-${attachment.name}`, name: attachment.name, path: attachment.path, size: attachment.size, kind: attachment.kind, content: '', dataUrl: '' });
  }
  private openViewer(att: PasteAttachment): void {
    this.closeViewer();
    // Documents are not viewable in-app — hand them to the OS default app.
    if (att.kind === 'doc' && att.path) {
      void this.openWithDefault(att.path);
      return;
    }
    const overlay = document.createElement('div');
    overlay.className = 'paste-viewer-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-label', att.name);

    const header = document.createElement('div');
    header.className = 'paste-viewer-header';
    const title = document.createElement('div');
    title.className = 'paste-viewer-title';
    if (att.kind === 'image') {
      const icon = document.createElement('span');
      icon.className = 'paste-viewer-title-icon';
      icon.textContent = '🖼';
      title.appendChild(icon);
    } else if (att.openOnClick) {
      const icon = document.createElement('span');
      icon.className = 'paste-viewer-title-icon';
      icon.textContent = fileIconOf(att.name, att.kind);
      title.appendChild(icon);
    } else {
      title.innerHTML = FILE_ICON_SVG;
    }
    const nameEl = document.createElement('span');
    nameEl.className = 'paste-viewer-name';
    nameEl.textContent = att.name;
    const meta = document.createElement('span');
    meta.className = 'paste-viewer-meta';
    meta.textContent = `${formatBytes(att.size)}${att.path ? ` · ${att.path}` : ''}`;
    title.append(nameEl, meta);
    const copyBtn = document.createElement('button');
    copyBtn.className = 'paste-viewer-copy';
    copyBtn.type = 'button';
    copyBtn.title = t('paste.copy');
    copyBtn.setAttribute('aria-label', t('paste.copy'));
    if (att.kind !== 'text') copyBtn.hidden = true;
    copyBtn.innerHTML = COPY_ICON_SVG;
    copyBtn.addEventListener('click', async () => {
      const pre = this.viewerEl?.querySelector('.paste-viewer-pre');
      if (!pre?.textContent) return;
      const copied = await copyTextToClipboard(pre.textContent);
      if (copied) {
        copyBtn.textContent = '✓';
        setTimeout(() => { copyBtn.innerHTML = COPY_ICON_SVG; }, 1200);
      } else {
        console.error('[pure] viewer copy failed');
      }
    });
    const closeBtn = document.createElement('button');
    closeBtn.className = 'paste-viewer-close';
    closeBtn.type = 'button';
    closeBtn.title = t('paste.closeTitle');
    closeBtn.setAttribute('aria-label', t('paste.close'));
    closeBtn.innerHTML = CLOSE_ICON_SVG;
    closeBtn.addEventListener('click', () => this.closeViewer());
    const actions = document.createElement('div');
    actions.className = 'paste-viewer-actions';
    actions.append(copyBtn, closeBtn);
    header.append(title, actions);

    const body = document.createElement('div');
    body.className = 'paste-viewer-body';
    if (att.kind === 'image') {
      if (att.dataUrl) {
        const img = document.createElement('img');
        img.className = 'paste-viewer-img';
        img.alt = att.name;
        img.src = att.dataUrl;
        body.appendChild(img);
      } else {
        // Double-click raced the async FileReader — hold a placeholder rather
        // than showing an empty text pane.
        const loading = document.createElement('div');
        loading.className = 'paste-viewer-loading';
        loading.textContent = t('paste.loading');
        body.appendChild(loading);
      }
    } else if (att.kind === 'text') {
      const pre = document.createElement('pre');
      pre.className = 'paste-viewer-pre';
      pre.textContent = att.content.slice(0, VIEWER_MAX_CHARS);
      body.appendChild(pre);
      if (att.truncated || att.content.length > VIEWER_MAX_CHARS) {
        const note = document.createElement('div');
        note.className = 'paste-viewer-truncated';          note.textContent = t('paste.truncatedFile')
            .replace('{shown}', VIEWER_MAX_CHARS.toLocaleString())
            .replace('{total}', formatBytes(att.size));
        body.appendChild(note);
      }
    } else {
      const info = document.createElement('div');
      info.className = 'paste-viewer-binary';
      info.innerHTML = `<span class="paste-viewer-binary-icon" aria-hidden="true">${fileIconOf(att.name, att.kind)}</span>`;
      const message = document.createElement('p');
      message.textContent = t('paste.binaryInfo').replace('{type}', att.mime || t('paste.unknownType'));
      info.appendChild(message);
      if (att.path) {
        const openBtn = document.createElement('button');
        openBtn.className = 'paste-viewer-open-default';
        openBtn.type = 'button';
        openBtn.textContent = t('paste.openWithDefault');
        openBtn.addEventListener('click', async () => {
          if (!isTauriRuntime()) return;
          try {
            const core = await loadTauriCore();
            await core?.invoke('open_path', { path: att.path });
          } catch (err) {
            console.error('[pure] open dropped file failed:', err);
          }
        });
        info.appendChild(openBtn);
      }
      body.appendChild(info);
    }

    overlay.append(header, body);
    document.body.appendChild(overlay);
    this.viewerEl = overlay;
    if (att.kind === 'text' && att.path && !att.content && isTauriRuntime()) {
      void (async () => {
        try {
          const core = await loadTauriCore();
          const absolute = att.path.replace(/\\/g, '/');
          const separator = absolute.lastIndexOf('/');
          const workspace = separator > 0 ? absolute.slice(0, separator) : absolute;
          const content = await core?.invoke<string>('read_file', { workspace, path: absolute });
          const pre = body.querySelector('.paste-viewer-pre');
          if (pre && typeof content === 'string') pre.textContent = content.slice(0, VIEWER_MAX_CHARS);
        } catch {
          const pre = body.querySelector('.paste-viewer-pre');
          if (pre) pre.textContent = t('paste.fileExpired');
        }
      })();
    }
    // Click on the backdrop closes; clicks inside (scroll etc.) do not.
    overlay.addEventListener('mousedown', (e) => {
      if (e.target === overlay) this.closeViewer();
    });
    document.addEventListener('keydown', this.onViewerKeydown);
    closeBtn.focus();
  }

  private onViewerKeydown = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') this.closeViewer();
  };

  private closeViewer(): void {
    if (!this.viewerEl) return;
    this.viewerEl.remove();
    this.viewerEl = null;
    document.removeEventListener('keydown', this.onViewerKeydown);
  }

  private async openWithDefault(path: string): Promise<void> {
    if (!isTauriRuntime() || !path) return;
    try {
      const core = await loadTauriCore();
      await core?.invoke('open_path', { path });
    } catch (err) {
      console.error('[pure] open attachment failed:', err);
    }
  }
}

/** Every image/* file the clipboard exposes (items first, then files). */
function mimeOfFileName(name: string): string {
  const ext = name.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? '';
  const types: Record<string, string> = {
    txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', tsv: 'text/tab-separated-values',
    json: 'application/json', js: 'text/javascript', ts: 'text/typescript', jsx: 'text/javascript', tsx: 'text/typescript',
    html: 'text/html', css: 'text/css', xml: 'application/xml', py: 'text/x-python', rs: 'text/x-rust',
    pdf: 'application/pdf', zip: 'application/zip',
  };
  return types[ext] || 'application/octet-stream';
}

function isBrowserTextFile(name: string, mime: string): boolean {
  if (mime.startsWith('text/')) return true;
  if (mime === 'application/json' || mime === 'application/xml' || mime === 'application/javascript') return true;
  return ['txt', 'md', 'csv', 'tsv', 'json', 'js', 'ts', 'jsx', 'tsx', 'html', 'css', 'xml', 'py', 'rs', 'go', 'java', 'c', 'cpp', 'h', 'sql', 'sh', 'log'].includes(name.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? '');
}

/**
 * Classify a dropped/attached file into an attachable kind, or null when it
 * must be REJECTED (binary archives/executables the agent can't read).
 * Images are capped at MAX_IMAGE_BYTES, everything else at MAX_UPLOAD_BYTES.
 */
export function classifyUploadFile(name: string, mime: string, size: number): 'text' | 'image' | 'doc' | null {
  if (size > MAX_UPLOAD_BYTES) return null;
  if (mime.startsWith('image/')) return size > MAX_IMAGE_BYTES ? null : 'image';
  if (isDocFileName(name) || mime === 'application/pdf' || mime.startsWith('application/vnd.')) return 'doc';
  if (isBrowserTextFile(name, mime)) return 'text';
  // Everything else (zip/rar/7z/tar/gz, exe, dmg, octet-stream binaries…) is
  // binary — not attachable.
  return null;
}

export const UPLOAD_LIMITS = { MAX_ATTACHMENTS, MAX_UPLOAD_BYTES, MAX_IMAGE_BYTES } as const;

function imageFilesOf(cd: DataTransfer | null): File[] {
  if (!cd) return [];
  const files: File[] = [];
  for (const item of Array.from(cd.items)) {
    if (item.kind === 'file' && item.type.startsWith('image/')) {
      const f = item.getAsFile();
      if (f) files.push(f);
    }
  }
  // Some platforms (older WebKit) only surface files via `cd.files`.
  if (files.length === 0) {
    for (const f of Array.from(cd.files)) {
      if (f.type.startsWith('image/')) files.push(f);
    }
  }
  return files;
}
