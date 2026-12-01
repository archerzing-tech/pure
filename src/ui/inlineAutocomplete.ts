// src/ui/inlineAutocomplete.ts
// Context-based inline autocomplete for the composer. Three entry points, kept
// apart so one never pollutes another: `/` lists commands, `@` lists skills,
// and ordinary typed prefixes suggest recent session titles, past commands and
// written paths from the local store. Tab always accepts; Enter accepts too
// when the user opened a `/` or `@` menu (explicit intent), while a popup that
// opened by itself still requires arrow/mouse navigation. Insert replaces the
// current token; Esc closes. DOM lives here (positioning mirrors composerSelect:
// fixed coords below the input, outside-mousedown/resize/scroll dismiss) so
// main.ts only constructs the class. The pure filter + candidate builder are
// exported for unit tests.

import { loadSessionList, loadSessionStats } from './store';

export interface AutocompleteCandidate {
  /** Display text. */
  label: string;
  /** Text inserted at the caret (replaces the current token). */
  insert: string;
  kind: 'session' | 'command' | 'path' | 'prompt' | 'slash' | 'skill';
  /** 参与查询匹配的文本；默认 label + insert。skill 只给名字，不让描述里的
   *  词把无关技能带进来（opencode 的 @ 菜单同款判例）。 */
  match?: string;
}

/** Extra candidates the host supplies (live runtime state rather than the
 *  cached store scan) — e.g. MCP prompt templates from connected servers. */
export interface AutocompleteSources {
  extraCandidates?: () => Promise<AutocompleteCandidate[]> | AutocompleteCandidate[];
  /** `@` 后面只列技能：用户点名某个 skill 是他明确的执行选择，不能被历史命令、
   *  会话标题这类模糊候选淹没。 */
  skillCandidates?: () => Promise<AutocompleteCandidate[]> | AutocompleteCandidate[];
  /** `/` 后面只列命令（内置命令 + MCP 提示模板），与技能、文件候选隔离。 */
  commandCandidates?: () => Promise<AutocompleteCandidate[]> | AutocompleteCandidate[];
}

const KIND_LABEL: Record<AutocompleteCandidate['kind'], string> = {
  session: '⌘',
  command: '$',
  path: '📁',
  prompt: '⚡',
  slash: '/',
  skill: '✦',
};

/** Word characters for token extraction (incl. CJK, path separators, dots). */
const PREFIX_RE = /[\w一-鿿./-]+$/;

/** `@skill-name`：@ 与名字算同一个待替换 token，允许空名字（只打一个 @ 就列出
 *  全部技能）。名字字符集与 PREFIX_RE 一致，但不含路径分隔符。 */
const AT_RE = /@([\w一-鿿.-]*)$/;

/** `/command`：必须位于输入开头或空白之后，避免把 `src/ui` 里的斜杠当成命令。 */
const SLASH_RE = /(?:^|\s)\/([\w-]*)$/;

/** Case-insensitive prefix filter: starts-with matches sort first, then
 * containment, alpha-stable, deduped by insert, capped at `limit`. */
export function filterCandidates(prefix: string, candidates: AutocompleteCandidate[], limit = 8): AutocompleteCandidate[] {
  const p = prefix.trim().toLowerCase();
  if (!p) return [];
  const seen = new Set<string>();
  const matches: AutocompleteCandidate[] = [];
  for (const c of candidates) {
    if (seen.has(c.insert)) continue;
    const hay = (c.match ?? `${c.label} ${c.insert}`).toLowerCase();
    if (hay.includes(p)) {
      seen.add(c.insert);
      matches.push(c);
    }
  }
  matches.sort((a, b) => {
    const aStart = a.label.toLowerCase().startsWith(p) ? 0 : 1;
    const bStart = b.label.toLowerCase().startsWith(p) ? 0 : 1;
    if (aStart !== bStart) return aStart - bStart;
    return a.label.localeCompare(b.label);
  });
  return matches.slice(0, limit);
}

// ── Candidate sources (real store context, cached briefly) ──

const MAX_CANDIDATE_SESSIONS = 12;
const MAX_COMMANDS = 24;
const MAX_PATHS = 16;
const CACHE_TTL_MS = 30_000;

let candidatesCache: { at: number; items: AutocompleteCandidate[] } | null = null;

/** Build context candidates from the local store: recent session titles,
 * top past command strings, and recent file-write paths. Cached 30s. */
export async function buildContextCandidates(): Promise<AutocompleteCandidate[]> {
  const now = Date.now();
  if (candidatesCache && now - candidatesCache.at < CACHE_TTL_MS) return candidatesCache.items;

  const items: AutocompleteCandidate[] = [];
  const seen = new Set<string>();
  const push = (c: AutocompleteCandidate): void => {
    if (!seen.has(c.insert)) {
      seen.add(c.insert);
      items.push(c);
    }
  };

  const metas = (await loadSessionList()).slice(0, MAX_CANDIDATE_SESSIONS);
  for (const meta of metas) {
    if (meta.title) push({ label: meta.title, insert: meta.title, kind: 'session' });
  }

  const commandCount = new Map<string, number>();
  const paths: string[] = [];
  for (const meta of metas) {
    const stats = loadSessionStats(meta.id);
    for (const cmd of stats.commands ?? []) commandCount.set(cmd.command, (commandCount.get(cmd.command) ?? 0) + 1);
    for (const w of stats.fileWrites ?? []) paths.push(w.path);
  }
  const topCommands = [...commandCount.entries()].sort((a, b) => b[1] - a[1]).slice(0, MAX_COMMANDS);
  for (const [cmd] of topCommands) push({ label: cmd, insert: cmd, kind: 'command' });
  for (const p of paths.slice(0, MAX_PATHS)) push({ label: p, insert: p, kind: 'path' });

  candidatesCache = { at: now, items };
  return items;
}

// ── DOM layer ──

export class InlineAutocomplete {
  private readonly input: HTMLTextAreaElement;
  private popup: HTMLDivElement | null = null;
  private items: AutocompleteCandidate[] = [];
  private activeIndex = 0;
  private tokenStart = 0;
  /** 当前弹层由哪种触发符打开：只有显式的 `/` `@` 菜单才让 Enter 直接选中。 */
  private trigger: 'at' | 'slash' | 'plain' = 'plain';
  private open = false;
  private queryTimer: number | null = null;
  private candidatesPromise: Promise<AutocompleteCandidate[]> | null = null;
  private suppressNextInput = false;
  /** IME composition (拼音→汉字) owns the keyboard while it runs. */
  private composing = false;
  /** Whether the user has touched the popup itself (arrows / mouse). Enter
   *  only accepts a candidate once this is true — see onKeydown. */
  private userNavigated = false;

  constructor(input: HTMLTextAreaElement, private readonly sources: AutocompleteSources = {}) {
    this.input = input;
    input.addEventListener('input', this.onInput);
    input.addEventListener('keydown', this.onKeydown);
    input.addEventListener('compositionstart', this.onCompositionStart);
    input.addEventListener('compositionend', this.onCompositionEnd);
    input.addEventListener('blur', this.close);
    input.addEventListener('scroll', this.close);
  }

  destroy(): void {
    this.close();
    this.input.removeEventListener('input', this.onInput);
    this.input.removeEventListener('keydown', this.onKeydown);
    this.input.removeEventListener('compositionstart', this.onCompositionStart);
    this.input.removeEventListener('compositionend', this.onCompositionEnd);
    this.input.removeEventListener('blur', this.close);
    this.input.removeEventListener('scroll', this.close);
  }

  /**
   * 输入法组字（拼音→汉字）时，键盘是输入法的：那个 Enter 是确认候选字，不是
   * 给这个弹窗的命令。main.ts 发给引擎的 Enter 早就这么防了，这里当初漏了 ——
   * 后果是在中文句子里插进一条历史命令（用户完全没打过的东西），而且整个弹窗
   * 会把组字过程中的 input 事件当成"前缀查询"，边拼边弹。
   */
  private readonly onCompositionStart = (): void => {
    this.composing = true;
    this.close();
  };

  private readonly onCompositionEnd = (): void => {
    this.composing = false;
  };

  /** 当前待补全 token。`@` 触发技能选择，`/` 触发命令菜单，其余走上下文候选。 */
  private currentToken(): { token: string; start: number; kind: 'at' | 'slash' | 'plain' } | null {
    const caret = this.input.selectionStart ?? this.input.value.length;
    const before = this.input.value.slice(0, caret);
    const at = before.match(AT_RE);
    if (at) return { token: at[1], start: caret - at[1].length - 1, kind: 'at' };
    const slash = before.match(SLASH_RE);
    if (slash) return { token: slash[1], start: caret - slash[1].length - 1, kind: 'slash' };
    const m = before.match(PREFIX_RE);
    if (!m) return null;
    return { token: m[0], start: caret - m[0].length, kind: 'plain' };
  }

  private readonly onInput = (): void => {
    if (this.suppressNextInput) {
      this.suppressNextInput = false;
      return;
    }
    // Mid-composition text is a pinyin buffer, not a prefix the user meant to
    // search with: querying it opens a popup over the sentence being typed.
    if (this.composing) return;
    this.close();
    const tok = this.currentToken();
    if (!tok) return;
    // 普通前缀至少两个字符才值得弹（逐字弹会遮挡刚打的正文）；只打一个 `@`
    // 或 `/` 就要给出完整菜单，这是入口本身，不是模糊查询（opencode 同款）。
    if (tok.kind === 'plain' && tok.token.length < 2) return;
    this.scheduleQuery(tok.token, tok.start, tok.kind);
  };

  private scheduleQuery(prefix: string, start: number, kind: 'at' | 'slash' | 'plain'): void {
    if (this.queryTimer !== null) window.clearTimeout(this.queryTimer);
    this.queryTimer = window.setTimeout(() => void this.runQuery(prefix, start, kind), 120);
  }

  private async runQuery(prefix: string, start: number, kind: 'at' | 'slash' | 'plain'): Promise<void> {
    this.queryTimer = null;
    if (document.activeElement !== this.input) return;
    let matches: AutocompleteCandidate[];
    if (kind === 'at' || kind === 'slash') {
      const source = kind === 'at' ? this.sources.skillCandidates : this.sources.commandCandidates;
      const options = source ? await source() : [];
      // 空名字 = 刚打触发符：直接列出整个菜单，这就是用户要的"选择列表"。
      matches = prefix ? filterCandidates(prefix, options, 10) : options.slice(0, 10);
    } else {
      if (!this.candidatesPromise) this.candidatesPromise = buildContextCandidates();
      const candidates = await this.candidatesPromise;
      // Host-supplied candidates are live state, so they are fetched per query
      // (not cached with the store scan) and ranked first: an MCP prompt the user
      // just typed a prefix of should not be pushed out by historic paths.
      const extra = this.sources.extraCandidates ? await this.sources.extraCandidates() : [];
      matches = filterCandidates(prefix, [...extra, ...candidates]);
    }
    if (matches.length === 0) {
      this.close();
      return;
    }
    this.openPopup(matches, start, kind);
  }

  private openPopup(items: AutocompleteCandidate[], tokenStart: number, trigger: 'at' | 'slash' | 'plain'): void {
    this.closePopupDom();
    this.items = items;
    this.tokenStart = tokenStart;
    this.trigger = trigger;
    this.activeIndex = 0;
    this.userNavigated = false;

    this.popup = document.createElement('div');
    this.popup.className = 'ac-popup';
    this.popup.setAttribute('role', 'listbox');
    items.forEach((item, index) => {
      const row = document.createElement('div');
      row.className = 'ac-item';
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', index === 0 ? 'true' : 'false');
      row.dataset.index = String(index);
      const kind = document.createElement('span');
      kind.className = 'ac-item-kind';
      kind.textContent = KIND_LABEL[item.kind];
      const text = document.createElement('span');
      text.className = 'ac-item-text';
      text.textContent = item.label;
      row.append(kind, text);
      row.addEventListener('mouseenter', () => {
        this.activeIndex = index;
        this.userNavigated = true;
        this.highlight();
      });
      row.addEventListener('mousedown', (e) => e.preventDefault());
      row.addEventListener('click', () => this.choose(index));
      this.popup!.appendChild(row);
    });
    document.body.appendChild(this.popup);

    // Position below the input via fixed coordinates (same approach as
    // composerSelect) so transforms/overflow can never clip the list.
    const rect = this.input.getBoundingClientRect();
    const popupRect = this.popup.getBoundingClientRect();
    const below = Math.max(8, rect.bottom + 6);
    const fitsBelow = below + popupRect.height <= window.innerHeight - 8;
    this.popup.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - popupRect.width - 8))}px`;
    this.popup.style.top = `${fitsBelow ? below : Math.max(8, rect.top - popupRect.height - 6)}px`;
    this.popup.style.width = `${Math.min(360, Math.max(240, rect.width))}px`;
    this.open = true;
    this.highlight();
    document.addEventListener('mousedown', this.onDocumentMouseDown, true);
    window.addEventListener('resize', this.close);
    window.addEventListener('scroll', this.close, { passive: true });
  }

  private highlight(): void {
    this.popup?.querySelectorAll<HTMLElement>('.ac-item').forEach((el) => {
      const active = Number(el.dataset.index) === this.activeIndex;
      el.classList.toggle('active', active);
      el.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    this.popup?.querySelector<HTMLElement>(`.ac-item[data-index="${this.activeIndex}"]`)?.scrollIntoView({ block: 'nearest' });
  }

  private choose(index: number): void {
    const item = this.items[index];
    if (!item) return;
    const caret = this.input.selectionStart ?? this.input.value.length;
    const value = this.input.value;
    const next = value.slice(0, this.tokenStart) + item.insert + value.slice(caret);
    this.close();
    this.input.value = next;
    const pos = this.tokenStart + item.insert.length;
    this.input.setSelectionRange(pos, pos);
    // 插入后的 input 事件只用于让宿主的草稿状态跟上，不能拿来重新查询：
    // 选中 `/help` 后 token 仍是 `/help`，再查一次菜单会立刻弹回来，下一次
    // Enter 又变成选中而不是发送。
    this.suppressNextInput = true;
    this.input.dispatchEvent(new Event('input', { bubbles: true }));
    this.input.focus();
  }

  private readonly onKeydown = (e: KeyboardEvent): void => {
    if (!this.open) return;
    // The IME gets the keyboard first — see onCompositionStart.
    if (this.composing || e.isComposing || e.keyCode === 229) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      this.activeIndex = (this.activeIndex + 1) % this.items.length;
      this.userNavigated = true;
      this.highlight();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      this.activeIndex = (this.activeIndex - 1 + this.items.length) % this.items.length;
      this.userNavigated = true;
      this.highlight();
    } else if (e.key === 'Tab') {
      // Tab has no other meaning in a composer, so it accepts unconditionally.
      e.preventDefault();
      this.choose(this.activeIndex);
    } else if (e.key === 'Enter') {
      // 显式触发符打开的菜单（`/` 命令、`@` 技能）按 Enter 就选中，这是用户
      // 主动拉出的列表（opencode 的 Enter 行为）。普通前缀自动弹出的候选则必须
      // 先用方向键/鼠标走进去：那种弹层是猜用户要什么，一个 Enter 把草稿换成
      // 存过的 shell 命令，正是"出现我没打过的字"的旧 bug。
      if (!this.userNavigated && this.trigger === 'plain') {
        this.close();
        return;
      }
      e.preventDefault();
      this.choose(this.activeIndex);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      this.close();
    }
  };

  private readonly onDocumentMouseDown = (e: MouseEvent): void => {
    if (this.popup && !this.popup.contains(e.target as Node)) this.close();
  };

  private closePopupDom(): void {
    this.popup?.remove();
    this.popup = null;
    this.open = false;
    document.removeEventListener('mousedown', this.onDocumentMouseDown, true);
    window.removeEventListener('resize', this.close);
    window.removeEventListener('scroll', this.close);
  }

  private readonly close = (): void => {
    if (this.queryTimer !== null) {
      window.clearTimeout(this.queryTimer);
      this.queryTimer = null;
    }
    this.closePopupDom();
  };
}
