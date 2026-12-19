// src/ui/toolRow.ts
// Claude-Code-style inline tool-call rows. Tool calls render as rows inside the
// chat transcript (not floating toasts): each row shows a friendly name, an
// args summary, and a status (spinner → ✓/✗ + duration). Clicking a row toggles
// a body with the full Input (args) and Output (result).
// Shared by chat.ts (live streaming) and main.ts (session replay) so both
// render identically.

import { linkifyPaths } from './pathLink';
import { assetUrlFor } from './markdown';
import { wireInnerFollowTail, followInnerTail } from './scrollPin';
import { formatBytes } from '../shared/format';
import { stripAnsi } from '../shared/ansi';
import { isTauriRuntime } from '../shared/tauri';
import { loadConfig } from './config';
import { ASK_USER_TOOL_NAME } from '../coding-agent/interactionTool';
import type { GeneratedImage, SubagentActivityEvent } from '../shared/types';
import { renderToolDiff, type ToolDiffData } from './toolDiff';
import { startHeartbeat } from './heartbeat';
// Structured (JSON/YAML) highlighting reuses the same tree-shaken hljs core
// as markdown.ts — re-registering the grammars here is idempotent and keeps
// toolRow.ts self-contained (it is imported by chat.ts, main.ts and tests).
import hljs from 'highlight.js/lib/core';
import jsonGrammar from 'highlight.js/lib/languages/json';
import yamlGrammar from 'highlight.js/lib/languages/yaml';

hljs.registerLanguage('json', jsonGrammar);
hljs.registerLanguage('yaml', yamlGrammar);

// Friendly display names + icons per tool (Claude Code uses short verbs).
const TOOL_META: Record<string, { name: string; icon: string }> = {
  read_file:        { name: 'Read',          icon: '📖' },
  write_file:       { name: 'Write',         icon: '✏️' },
  edit_file:        { name: 'Edit',          icon: '✏️' },
  replace_files:    { name: 'Replace',       icon: '🔁' },
  list_files:       { name: 'List',          icon: '📂' },
  create_directory: { name: 'Make Directory', icon: '📁' },
  search_files:     { name: 'Search',        icon: '🔍' },
  glob_files:       { name: 'Glob',          icon: '🔎' },
  diff_files:       { name: 'Diff',          icon: '⇄' },
  execute_command:  { name: 'Bash',          icon: '🖥️' },
  git_diff:         { name: 'Git Diff',      icon: '⑂' },
  git_log:          { name: 'Git Log',       icon: '⑂' },
  git_status:       { name: 'Git Status',    icon: '⑂' },
  researcher_web:  { name: 'Web Research',  icon: '🧭' },
  researcher_docs: { name: 'Docs Research', icon: '📚' },
  code_searcher:   { name: 'Code Search',   icon: '🔍' },
  web_search:       { name: 'Web Search',    icon: '🌐' },
  web_fetch:        { name: 'Fetch',         icon: '📡' },
  web_scrape:       { name: 'Web Scrape',    icon: '🕷️' },
  web_public_api:   { name: 'Public API',    icon: '⚡' },
  web_researcher:   { name: 'Web Research',  icon: '🧭' },
  planner:          { name: 'Plan',          icon: '📋' },
  sys_info:         { name: 'System Info',   icon: 'ℹ️' },
  generate_image:   { name: 'Generate Image', icon: '🎨' },
  ask_user:         { name: 'Ask',          icon: '💬' },
  present_options:  { name: 'Options',      icon: '🧭' },
  // Subagent delegations (roster from SubagentOrchestrator): the SAME 🤖 icon
  // everywhere + a Chinese role label — tools keep their English verbs, so a
  // "colleague doing work" never typesets like a tool call (2026-09-17
  // user feedback: the two were indistinguishable in the transcript).
  researcher:       { name: '资料调研', icon: '🤖' },
  code_reviewer:    { name: '代码评审', icon: '🤖' },
  project_auditor:  { name: '项目体检', icon: '🤖' },
  task_planner:     { name: '任务规划', icon: '🤖' },
  code_editor:      { name: '代码修改', icon: '🤖' },
  deep_thinker:     { name: '深度思考', icon: '🤖' },
  ui_designer:      { name: '界面设计', icon: '🤖' },
};

// Subagent delegations that render with an agent identity (badge + tinted
// row). bash_executor is deliberately NOT in this set — same ruling as the
// activity rail's: it is a shell command wearing an agent wrapper, and users
// read it as a tool.
const SUBAGENT_TOOLS: ReadonlySet<string> = new Set([
  'researcher',
  'code_reviewer',
  'project_auditor',
  'task_planner',
  'code_editor',
  'deep_thinker',
  'ui_designer',
]);

export function isSubagentTool(toolName: string): boolean {
  return SUBAGENT_TOOLS.has(toolName);
}

/**
 * The two card species a tool round can contain: plain tool calls (read /
 * bash / search / sys_info…) and subagent delegations (parallel colleagues).
 * They never share one grid row — a sys_info probe and the three agents it
 * feeds must not read as simultaneous equals.
 */
export type ToolCardKind = 'tool' | 'agent';

export function toolCardKind(toolName: string): ToolCardKind {
  return isSubagentTool(toolName) ? 'agent' : 'tool';
}

/**
 * Class string for a tool-round grid, shared by live rendering (chat.ts) and
 * session replay (main.ts) so the two never drift.
 *
 * Agent runs carry an extra modifier: three parallel colleagues in one row at
 * the default 240px minimum squeezed each card down to ~255px, where the role
 * label (资料调研) broke into a vertical stack of single characters and the
 * args collapsed to zero width (2026-09-20 user report). `.tool-grid--agents`
 * raises the minimum column so the agents wrap to the next row instead of
 * being crushed — at the regular 876px transcript width three still share one
 * row.
 */
export function toolGridClass(kind: ToolCardKind): string {
  return kind === 'agent' ? 'bubble-row tool-grid tool-grid--agents' : 'bubble-row tool-grid';
}

/**
 * Group a round's tool cards into CONSECUTIVE same-kind runs: a kind change
 * opens a new row BELOW, never back into an earlier row. The transcript must
 * stay a monotone timeline — 分类不能重排时间顺序：[sys_info, agent×3] splits
 * into a tool row above an agent row (setup step, then the parallel swarm),
 * while [agent, agent, sys_info] keeps the sys_info BELOW the agents, because
 * that is the order the model issued those calls. Live rendering (chat.ts)
 * applies the same rule incrementally as cards stream in.
 */
export function groupToolRoundRuns<T>(items: T[], kindOf: (item: T) => ToolCardKind): Array<Array<T>> {
  const runs: Array<Array<T>> = [];
  for (const item of items) {
    const kind = kindOf(item);
    const last = runs[runs.length - 1];
    if (last && kindOf(last[0]) === kind) last.push(item);
    else runs.push([item]);
  }
  return runs;
}

export function toolDisplayName(toolName: string): string {
  return TOOL_META[toolName]?.name ?? toolName;
}

export function toolIcon(toolName: string): string {
  return TOOL_META[toolName]?.icon ?? '🔧';
}

// One-line args summary for the row header (e.g. `path="src/foo.ts"`,
// `query="..."`, `` `$ command` ``).
export function formatToolArgsSummary(toolName: string, args: Record<string, unknown> | undefined): string {
  if (!args) return '';
  const v = (k: string) => args[k];
  switch (toolName) {
    case 'researcher_web':
    case 'web_researcher':
      return typeof v('prompt') === 'string' ? `prompt="${String(v('prompt'))}"` : '';
    case 'researcher_docs':
      return typeof v('library') === 'string' && typeof v('topic') === 'string'
        ? `${String(v('library'))}: ${String(v('topic'))}`
        : '';
    case 'code_searcher':
      return typeof v('query') === 'string' ? `query="${String(v('query'))}"` : '';
    case 'web_search':
      return typeof v('query') === 'string' ? `query="${String(v('query'))}"` : '';
    case 'web_fetch':
    case 'web_scrape':
      return typeof v('url') === 'string' ? `url="${String(v('url'))}"` : '';
    case 'web_public_api':
      return typeof v('category') === 'string'
        ? `category="${String(v('category'))}"`
        : typeof v('query') === 'string' ? `query="${String(v('query'))}"` : '';
    case 'read_file':
    case 'write_file':
    case 'edit_file':
    case 'save_file_binary':
    case 'create_document':
    case 'list_files':
    case 'create_directory':
      return typeof v('path') === 'string' ? `path="${String(v('path'))}"` : '';
    case 'replace_files': {
      // 批量替换的参数是 files 数组（toolDefs.ts），读 path 永远落空——
      // 列出目标文件（超长收一刀），用户才知道这一刀落在哪几个文件上。
      const files = Array.isArray(v('files'))
        ? (v('files') as unknown[]).filter((f): f is string => typeof f === 'string')
        : [];
      if (files.length === 0) return '';
      return `files="${clipSummary(files.join(', '))}"`;
    }
    case 'execute_command':
    case 'bash_executor':
      return typeof v('command') === 'string' ? `$ ${String(v('command')).slice(0, 100)}` : '';
    case 'generate_image':
      return typeof v('prompt') === 'string' ? `prompt="${String(v('prompt')).slice(0, 80)}"` : '';
    case 'search_files':
    case 'glob_files':
      return typeof v('pattern') === 'string' ? `pattern="${String(v('pattern'))}"` : '';
    // Subagent delegations: surface the ask itself, clipped. A parallel batch
    // otherwise renders N look-alike "🤖 角色名 · 子 Agent" cards with no way
    // to tell which instance is which — the delegated question is the only
    // distinguishing mark (each role names its ask differently).
    case 'code_reviewer':
    case 'project_auditor':
      return typeof v('prompt') === 'string' ? `prompt="${clipSummary(String(v('prompt')))}"` : '';
    case 'task_planner':
      return typeof v('task') === 'string' ? `task="${clipSummary(String(v('task')))}"` : '';
    case 'code_editor':
      return typeof v('plan') === 'string' ? `plan="${clipSummary(String(v('plan')))}"` : '';
    case 'deep_thinker':
      return typeof v('question') === 'string' ? `question="${clipSummary(String(v('question')))}"` : '';
    case 'ui_designer':
      return typeof v('requirement') === 'string' ? `requirement="${clipSummary(String(v('requirement')))}"` : '';
    case 'researcher':
      return typeof v('topic') === 'string' ? `topic="${clipSummary(String(v('topic')))}"` : '';
    case ASK_USER_TOOL_NAME: {
      const questions = Array.isArray(v('questions'))
        ? (v('questions') as Array<Record<string, unknown>>)
        : [];
      const title = typeof v('title') === 'string' ? String(v('title')).trim() : '';
      const first = questions[0] && typeof questions[0].label === 'string' ? questions[0].label : '';
      const head = title || first;
      if (!head) return '';
      return questions.length > 1
        ? `${clipSummary(head)} 等 ${questions.length} 个问题`
        : clipSummary(head);
    }
    default:
      return '';
  }
}

/** One-line clip for delegation arg summaries: collapse whitespace, cap length. */
function clipSummary(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > 60 ? `${flat.slice(0, 60)}…` : flat;
}

export interface ToolRowResultMeta {
  success: boolean;
  duration: number;
  /** 分支中断结算（第 2 期）：'paused' = 用户暂停了这支子 agent（灰卡 ⏸），
   *  'stopped' = 用户点名取消（灰卡 ⏹）。二者都不是失败——不染红、不打 ✗，
   *  也不读失败 tooltip。会话重放（ToolExecMeta）与实时结算共用本字段。 */
  outcome?: 'paused' | 'stopped';
  /** 后台委派受理收执（2026-11-18 档二）：这不是产出，子任务还在后台跑。
   *  卡面走中性挂起态（灰，⏳ 后台运行中），不得渲染成绿 ✓ 完成；结算到达
   *  时同一张卡再 finalize 一次（resultEl 本就清空重建，可重入）。 */
  deferred?: boolean;
  /** 进程退出带走的后台支（2026-11-18 档二续）：恢复会话时那支的产出永远
   *  不会来。灰态 + 明说中断——它不是完成、不是失败，也不是用户停的。 */
  interrupted?: boolean;
  resultKind?: 'search' | 'fetch' | 'image' | 'diff';
  resultItems?: Array<{ title: string; snippet: string; url: string }>;
  /** Generated images (data URLs) rendered as <img> cards, ChatGPT/Gemini style. */
  resultImages?: GeneratedImage[];
  /** edit_file / write_file 的紧凑红绿 diff(见 toolDiff.ts),渲染于 Output 面板。 */
  resultDiff?: ToolDiffData;
  resultText?: string;
  /** Subagent interior-activity trace (live SubagentActivity lines), rendered
   * after the result wipe so finalize never shrinks the panel, and by session
   * replay so restored delegation cards show the same run narrative. */
  subagentTrace?: string[];
  /** 模型侧通知的界面译文（一行）。折叠态摘要行直接显示它；会话重放从
   *  ToolExecMeta 同名字段继承，旧快照没有就保持安静。 */
  noteLabel?: string;
}

export interface ToolRowHandle {
  el: HTMLElement;        // .bubble-row.tool-row-row wrapper
  details: HTMLDetailsElement;
  statusEl: HTMLElement;
  argsEl: HTMLElement;
  inputSection: HTMLElement;
  resultEl: HTMLElement;
  expandButton: HTMLButtonElement;
  /** 折叠态也可见的一行人话摘要（模型侧通知的译文）；无通知时 hidden。 */
  noteEl: HTMLElement;
  toolName: string;
  // The card's interior scroll window (.tool-row-scroll — Input+Output live
  // in it). appendToolStreamLine follow-tails it while a sub-agent's trace
  // (or a command log) streams, so the newest line stays in view unless the
  // user scrolled up inside the panel (scrollPin pin policy, card-scoped).
  scrollEl: HTMLElement;
  // Browser interval id for the elapsed-seconds pending heartbeat (see
  // startElapsedTicker); undefined when no window (DOM tests) or after stop.
  elapsedTimer?: () => void;
}

// Every tool row is a live execution trace. Open it initially so the user can
// follow inputs and outputs as they arrive; the native <details> control still
// lets the user collapse and reopen any row at any time. Settings → 外观 →
// 工具卡片 turns the auto-open off: rows then render as one-line summaries
// (still click-to-open). Unreadable config (pure DOM tests) keeps the
// historic open-by-default behavior.
export function shouldExpandToolRowInitially(_toolName: string): boolean {
  try {
    return loadConfig()?.toolCardsExpanded ?? true;
  } catch {
    return true;
  }
}

export function shouldUseTerminalPanel(toolName: string): boolean {
  // File / shell / search / git tools render as black console blocks. Web
  // lookups use the dedicated pale-blue surface below so their links and
  // snippets read as a separate knowledge-lookup result.

  switch (toolName) {
    case 'read_file':
    case 'write_file':
    case 'edit_file':
    case 'replace_files':
    case 'create_directory':
    case 'diff_files':
    case 'list_files':
    case 'search_files':
    case 'glob_files':
    case 'code_searcher':
    case 'execute_command':
    case 'git_diff':
    case 'git_log':
    case 'git_status':
    // Coding subagents that read files / run commands and report verdicts are
    // console tools too — their body must match the other dark terminal panels
    // (code_reviewer's transparent white body was the visible mismatch).
    case 'code_reviewer':
    case 'project_auditor':
    case 'task_planner':
    case 'code_editor':
    case 'bash_executor':
      return true;
    case 'researcher':
    case 'deep_thinker':
    case 'ui_designer':
      return false;
    default:
      return false;
  }
}

// Cap the display length of giant string args (e.g. write_file `content` with
// a whole HTML file): the Input panel is a live trace, not a file viewer — a
// tens-of-KB text node per streamed token is what used to freeze the UI. The
// full value lives on disk once the tool executes.
const MAX_FIELD_VALUE_CHARS = 4000;

// Line cap for terminal-style output — live stream AND final result. A chatty
// build/test command can emit thousands of lines, and every line past this
// bound is another DOM node (a text node or a highlighted <span>), which is
// what froze the UI on huge outputs. Live streaming stops appending past the
// cap (the adapter still collects every line for the LLM), and the final
// result is truncated to the same bound with a notice (truncateResultLines).
export const MAX_LIVE_STREAM_LINES = 500;

/** Cap terminal output to at most `maxLines` lines, appending a notice line
 * when lines were cut. The LLM still receives the FULL output in the tool
 * result — this bounds only what the panel preview renders (and what gets
 * persisted for session replay). */
export function truncateResultLines(text: string, maxLines = MAX_LIVE_STREAM_LINES): string {
  const lines = text.split('\n');
  // A trailing newline produces a final empty element that is NOT a real line:
  // exactly-cap output (500 lines + '\n') must not spuriously truncate with a
  // misleading "1 lines truncated" notice.
  if (lines[lines.length - 1] === '') lines.pop();
  if (lines.length <= maxLines) return text;
  const cut = lines.length - maxLines;
  return `${lines.slice(0, maxLines).join('\n')}\n… (${cut.toLocaleString()} lines truncated)`;
}

/** 子代理失败卡的部分产出抢救（四问题①，2026-10-12）：失败出口带回的
 *  finalOutput（中断/超时前已生成的内容）不该被 error 文本吞掉——卡上先说
 *  错因，再附已产出的部分，用户不用重跑就知道这支跑到了哪。rawResult 是
 *  结算体对象；无 finalOutput 时退回纯 error，普通工具失败不受影响。 */
export function failureResultPreview(error: string | undefined, rawResult: unknown): string {
  const head = String(error ?? '子代理失败');
  const partial = rawResult && typeof rawResult === 'object' && 'finalOutput' in rawResult
    ? String((rawResult as { finalOutput?: unknown }).finalOutput ?? '').trim()
    : '';
  if (!partial) return head;
  return `${head}\n\n── 中断前已产出的部分内容 ──\n${truncateResultLines(partial)}`;
}

// ── Structured (JSON/YAML) detection + formatting ──
// Tool input/output that happens to be JSON or YAML (cat package.json in
// Bash, read_file of a config, a web_fetch API payload, a JSON-typed arg) is
// pretty-printed and syntax-highlighted instead of dumped as raw text.
// JSON is re-serialized with 2-space indent; YAML is only highlighted (no
// YAML parser is bundled, so re-indenting would risk corrupting the text).

export type StructuredLanguage = 'json' | 'yaml';

export interface StructuredText {
  language: StructuredLanguage;
  /** Pretty-printed (JSON) or original (YAML) text, ready to highlight. */
  formatted: string;
}

// Cap for attempting structured parsing — beyond this the text is left as-is
// (a giant log dump is not worth JSON.parsing + re-serializing for display).
export const MAX_STRUCTURED_FORMAT_CHARS = 100_000;

// Conservative YAML sniff: every non-empty line must look like a mapping entry
// (simple/letter-led key, quoted key), a list item, a comment, or a document
// marker; at least TWO such lines with at least ONE real mapping entry. This
// rejects terminal noise (`-rw-r--r-- … 12:00 file`, `abc1234 commit msg`,
// `KEY=value` env lines, single-line query strings like `node: 22`) while
// accepting real YAML documents (compose/k8s configs, .yml files).
function looksLikeYaml(text: string): boolean {
  const lines = text.split('\n');
  if (lines.length < 2) return false;
  let structure = 0;
  let mappings = 0;
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '');
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^---$|^\.\.\.$/.test(trimmed) || trimmed.startsWith('#')) { structure++; continue; }
    if (/^\s*- /.test(line)) { structure++; continue; }
    if (/^\s*(?:[\w@][\w.@\/-]*|"[^"]*"|'[^']*')\s*:(\s|$)/.test(line)) { structure++; mappings++; continue; }
    return false;
  }
  return structure >= 2 && mappings >= 1;
}

/** Detect JSON/YAML in a tool input or output string. Returns null for plain
 * text (callers then render it verbatim). */
export function formatStructuredText(text: string): StructuredText | null {
  if (!text || text.length > MAX_STRUCTURED_FORMAT_CHARS) return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (trimmed[0] === '{' || trimmed[0] === '[') {
    try {
      return { language: 'json', formatted: JSON.stringify(JSON.parse(trimmed), null, 2) };
    } catch { /* not JSON — fall through to YAML */ }
  }
  if (looksLikeYaml(trimmed)) return { language: 'yaml', formatted: text };
  return null;
}

// Render pretty text with hljs token spans. hljs escapes the source before
// wrapping tokens, so innerHTML is safe; the fallback degrades to textContent.
function renderStructured(container: HTMLElement, language: StructuredLanguage, text: string): void {
  // Guard against ANSI escape codes from logs / colored command output.
  const clean = stripAnsi(text);
  try {
    container.innerHTML = hljs.highlight(clean, { language }).value;
  } catch {
    container.textContent = clean;
  }
}

// ── Pending-state label ──
// What the row is DOING while it runs, shown in place of the generic
// "等待输出" placeholder so a write that hasn't emitted its first progress
// chunk yet reads as "正在写入 …" instead of "waiting for output". The path
// (and content size, matching the Rust "Wrote N bytes" result) appear as
// soon as the tool-call args arrive — see updateToolRowArgs.
export function pendingActionLabel(toolName: string, args: Record<string, unknown> | undefined): string {
  switch (toolName) {
    case 'write_file': {
      const path = typeof args?.path === 'string' ? args.path : '';
      if (!path) return '正在写入文件…';
      const content = typeof args?.content === 'string' ? args.content : '';
      return `正在写入 ${path}（${formatBytes(byteLength(content))}）`;
    }
    case 'edit_file': {
      const path = typeof args?.path === 'string' ? args.path : '';
      return path ? `正在编辑 ${path}…` : '正在编辑文件…';
    }
    case 'replace_files': {
      // 参数名是 files 数组（toolDefs.ts / 适配器同款）：单文件亮路径，
      // 多文件报个数——与 read_files 的「N 个文件」同一口吻。
      const files = Array.isArray(args?.files)
        ? (args?.files as unknown[]).filter((f): f is string => typeof f === 'string')
        : [];
      if (files.length === 0) return '正在替换文件内容…';
      return files.length === 1 ? `正在替换 ${files[0]}…` : `正在替换 ${files.length} 个文件…`;
    }
    case 'save_file_binary': {
      const path = typeof args?.path === 'string' ? args.path : '';
      return path ? `正在保存 ${path}…` : '正在保存文件…';
    }
    case 'create_document': {
      const path = typeof args?.path === 'string' ? args.path : '';
      if (!path) return '正在生成文档…';
      // 「做个 PPT」轮的行内实时态：亮目标文件名（含扩展名），用户能对上
      // 「在生成哪一份」，而不是一句泛化的「正在生成文档」。
      const name = path.replaceAll('\\', '/').split('/').pop() || path;
      return `正在生成 ${name}…`;
    }
    case 'read_file': {
      // 长读的行内实时态（2026-10-15）：path 在 args 里一到就亮出来——参数
      // 流式期间行头不再是空的「等待输出」，用户能对上「在读哪个文件」。
      const path = typeof args?.path === 'string' ? args.path : '';
      return path ? `正在读取 ${path}…` : '正在读取文件…';
    }
    case 'engine.read_file': {
      const path = typeof args?.path === 'string' ? args.path : '';
      return path ? `正在读取 ${path}…` : '正在读取文件…';
    }
    case 'read_files': {
      const paths = Array.isArray(args?.paths) ? args.paths : undefined;
      return paths && paths.length > 0 ? `正在读取 ${paths.length} 个文件…` : '正在读取文件…';
    }
    case 'execute_command':
      return '正在执行命令…';
    case 'researcher_web':
      return '正在研究网页资料…';
    case 'researcher_docs':
      return '正在检索官方文档…';
    case 'code_searcher':
      return '正在搜索代码库…';
    case 'web_search':
      return '正在搜索…';
    case 'web_fetch':
      return '正在获取页面…';
    case 'web_researcher':
      return '正在研究网页资料…';
    case 'generate_image':
      return '正在生成图片…';
    case 'planner':
      return '正在制定执行计划…';
    case 'project_auditor':
      return '正在审计项目安全与交付风险…';
    case 'create_directory':
      return '正在创建目录…';
    default:
      return '等待输出';
  }
}

function byteLength(s: string): number {
  // UTF-8 byte length — matches the Rust side's content.len() so the size in
  // the placeholder agrees with the "Wrote N bytes" final result.
  try {
    return new TextEncoder().encode(s).length;
  } catch {
    return s.length;
  }
}

// ── Mid-stream partial-args probe ──
// 巨型字符串参数（write_file 的 content，一整个 HTML 文件）要等模型把参数
// 整段生成完，JSON 才第一次合法——在那之前 parseToolCallBuffer 恒返回
// {}，行头摘要与等待文案全程停在「正在写入文件…」，零字节反馈（2026-10-20
// 用户报的长文档读写零反馈缺陷）。这个容错探针从半截 buffer 里抠出已经
// 到达的参数：完整值照常收；仍在流式中的收尾值只对 content 这类「体量即
// 反馈」的键放行——路径类键必须是完整值，半截路径会渲染出误导行头。

/** Keys allowed to appear MID-STREAM (still open, no closing quote): the
 *  giant body args whose growing size IS the feedback. Identity-ish keys
 *  (path, url, command, …) only ever count when complete. */
const PARTIAL_SAFE_ARG_KEYS: ReadonlySet<string> = new Set(['content']);

/** Strict decode of one complete string body (quotes already sliced off by
 *  the caller). A torn escape at the slice edge returns undefined. */
function decodeJsonString(raw: string): string | undefined {
  try {
    return JSON.parse(`"${raw}"`) as string;
  } catch {
    return undefined;
  }
}

/**
 * Tolerantly extract the args already visible in a PARTIAL tool-arguments
 * JSON buffer (the OpenAI tool_call_delta accumulation). Walks the text
 * string-aware and depth-aware, so nested keys never leak in as top level,
 * and decodes every value with real JSON.parse (never regex-unescaping).
 * Returns undefined when nothing displayable has arrived yet — the caller
 * keeps its previous state instead of flashing an empty row head.
 */
export function extractPartialToolArgs(buf: string | undefined): Record<string, unknown> | undefined {
  const text = (buf ?? '').trim();
  // The streaming buffer is the raw arguments object; anything else (empty,
  // prose, a bare string) carries no displayable args.
  if (!text.startsWith('{')) return undefined;
  const args: Record<string, unknown> = {};
  let depth = 0;                 // {} / [] nesting — pairs only count at depth 1
  let key: string | null = null; // depth-1 key awaiting its value
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      // Walk to the closing quote (escape-aware); a torn escape at the
      // buffer tail reads as "still open".
      let j = i + 1;
      let closed = false;
      while (j < text.length) {
        const d = text[j];
        if (d === '\\') {
          if (j + 1 >= text.length) break;
          j += 2;
          continue;
        }
        if (d === '"') { closed = true; break; }
        j++;
      }
      const body = text.slice(i + 1, closed ? j : text.length);
      if (!closed) {
        // Still-streaming string: only the giant body args are worth showing
        // mid-generation, and only under a key we deliberately allow.
        if (depth === 1 && key !== null && PARTIAL_SAFE_ARG_KEYS.has(key) && body.length > 0) {
          const decoded = decodeJsonString(body);
          if (decoded !== undefined) args[key] = decoded;
        }
        break; // nothing complete can follow an open string
      }
      if (depth === 1) {
        const decoded = decodeJsonString(body);
        if (decoded !== undefined) {
          // Key vs value: a key is followed by `:` after optional whitespace.
          let k = j + 1;
          while (k < text.length && /\s/.test(text[k])) k++;
          if (text[k] === ':') {
            key = decoded;
            i = k + 1;
            continue;
          }
          if (key !== null) args[key] = decoded;
        }
        key = null;
      }
      i = j + 1;
      continue;
    }
    if (c === '{' || c === '[') {
      if (depth === 1) key = null; // a container IS the value — pair done
      depth++;
      i++;
      continue;
    }
    if (c === '}' || c === ']') { depth--; i++; continue; }
    if (c === ',' && depth === 1) { key = null; i++; continue; }
    i++;
  }
  return Object.keys(args).length > 0 ? args : undefined;
}

export function formatLiveOutputStatus(toolName: string, bytes: number, latestLine = ''): string {
  if (toolName === 'write_file' && latestLine.startsWith('正在写入 ')) return latestLine;
  if (toolName === 'execute_command') return `已输出 ${formatBytes(bytes)}`;
  return `已收到输出 ${formatBytes(bytes)}`;
}

function updateLiveOutputStatus(row: ToolRowHandle, kind: 'stdout' | 'stderr', line: string): void {
  const previous = Number(row.resultEl.dataset.outputBytes ?? 0);
  const bytes = previous + byteLength(line) + 1;
  row.resultEl.dataset.outputBytes = String(bytes);
  let status = row.resultEl.querySelector('.tool-row-live-status') as HTMLElement | null;
  if (!status) {
    status = document.createElement('div');
    status.className = 'tool-row-live-status';
    status.setAttribute('aria-live', 'polite');
    row.resultEl.prepend(status);
  }
  status.textContent = formatLiveOutputStatus(row.toolName, bytes, kind === 'stderr' ? `错误输出 ${formatBytes(bytes)}` : line);
}

function displayArgValue(value: unknown): string {
  const s = typeof value === 'string' ? value : JSON.stringify(value);
  if (s.length <= MAX_FIELD_VALUE_CHARS) return s;
  const truncated = s.length - MAX_FIELD_VALUE_CHARS;
  return `${s.slice(0, MAX_FIELD_VALUE_CHARS)}\n… (${truncated.toLocaleString()} chars truncated)`;
}

function makeFieldRow(key: string, value: unknown): HTMLElement {
  const field = document.createElement('div');
  field.className = 'tool-row-field';
  const k = document.createElement('span');
  k.className = 'tool-row-field-key';
  k.textContent = key;
  const val = document.createElement('span');
  val.className = 'tool-row-field-value';
  // JSON-typed args (a config document being written, an API payload) render
  // pretty-printed + highlighted like tool output; everything else stays the
  // plain one-line value.
  const structured = formatStructuredText(typeof value === 'string' ? value : JSON.stringify(value));
  if (structured) {
    val.classList.add('tool-row-field-structured');
    // Same display cap as plain values, applied AFTER pretty-printing so a
    // formatted document still fits the row.
    let display = structured.formatted;
    if (display.length > MAX_FIELD_VALUE_CHARS) {
      const cut = display.length - MAX_FIELD_VALUE_CHARS;
      display = `${display.slice(0, MAX_FIELD_VALUE_CHARS)}\n… (${cut.toLocaleString()} chars truncated)`;
    }
    renderStructured(val, structured.language, display);
  } else {
    val.textContent = displayArgValue(value);
  }
  field.append(k, val);
  return field;
}

function fillInputSection(section: HTMLElement, args: Record<string, unknown>): void {
  section.querySelectorAll('.tool-row-field').forEach((f) => f.remove());
  const keys = Object.keys(args).filter((k) => k !== '');
  for (const k of keys) {
    section.appendChild(makeFieldRow(k, args[k]));
  }
  // Path arguments (path=…, files=[…]) become clickable-to-open.
  linkifyPaths(section);
}

// Web tools also arrive from MCP servers, registered as `serverName__toolName`
// (e.g. a `web-search` server exposing `search`). Match the base name after
// the server prefix so MCP search/fetch tools get the same treatment as the
// built-in web_search / web_fetch: light-blue card, read-only permission
// class, browser-toggle gate and workspace independence. web_researcher is
// excluded here — it is a subagent tool, not a plain web read.
const WEB_TOOL_BASE_NAMES = new Set(['web_search', 'web_fetch', 'web_scrape', 'web_public_api', 'researcher_web', 'researcher_docs', 'web-search', 'web-fetch', 'web-scrape', 'search', 'fetch']);

export function isWebSearchLike(toolName: string): boolean {
  const base = toolName.includes('__') ? toolName.slice(toolName.lastIndexOf('__') + 2) : toolName;
  return WEB_TOOL_BASE_NAMES.has(base);
}

export function createToolRow(toolName: string, args: Record<string, unknown>): ToolRowHandle {
  const wrapper = document.createElement('div');
  wrapper.className = 'bubble-row tool-row-row';
  wrapper.dataset.toolName = toolName;

  const details = document.createElement('details');
  details.className = 'tool-row pending';
  if (toolName === 'sys_info') details.classList.add('sys-info');
  if (isSubagentTool(toolName)) {
    details.classList.add('subagent-row');
    // Hover reveals the exact machine id (code_reviewer / ui_designer / …).
    details.title = toolName;
  }
  // The researcher SUBAGENT is web research too — same pale-blue surface as
  // its sibling web tools (its old classless body was the visible mismatch).
  if (isWebSearchLike(toolName) || toolName === 'web_researcher' || toolName === 'researcher') {
    details.classList.add('web-tool');
  }
  if (toolName === 'web_researcher') details.classList.add('web-researcher');
  if (toolName === 'planner') details.classList.add('planner');

  const summary = document.createElement('summary');
  summary.className = 'tool-row-summary';
  // 头部字段放在单独的 nowrap 容器里：摘要行本身仍允许 note 换到第二行，
  // 但工具/控制台/子 Agent 三种卡的 header 字段永远保持一行，窗口拉宽或
  // 收窄只让参数/名称省略，不再把状态和展开按钮挤到下一行。
  const head = document.createElement('span');
  head.className = 'tool-row-head';

  const icon = document.createElement('span');
  icon.className = 'tool-row-icon';
  icon.textContent = toolIcon(toolName);

  const name = document.createElement('span');
  name.className = 'tool-row-name';
  name.textContent = toolDisplayName(toolName);
  // Narrow parallel columns ellipsize the header text; the title carries the
  // full string so a hover (or screen reader) still tells the whole story.
  name.title = toolDisplayName(toolName);

  // Identity chip for delegations — the same cyan "Agent" badge the floating
  // rail uses, so the transcript and the rail speak one language.
  const summaryItems: HTMLElement[] = [icon, name];
  if (isSubagentTool(toolName)) {
    const agentBadge = document.createElement('span');
    agentBadge.className = 'tool-row-agent-badge';
    agentBadge.textContent = '子 Agent';
    summaryItems.push(agentBadge);
  }

  const argsEl = document.createElement('span');
  argsEl.className = 'tool-row-args';
  argsEl.textContent = formatToolArgsSummary(toolName, args);
  argsEl.title = argsEl.textContent;

  const statusEl = document.createElement('span');
  statusEl.className = 'tool-row-status';
  // Pending state shows a spinner only — the "what are we waiting for" cue
  // lives inside the Output panel (.tool-row-waiting + live streamed lines),
  // which is where the user actually looks for the result.
  statusEl.innerHTML = '<span class="spinner"></span>';

  const expandButton = document.createElement('button');
  expandButton.type = 'button';
  expandButton.className = 'tool-row-expand-btn';
  expandButton.setAttribute('aria-pressed', 'false');
  setToolRowExpandedLabel(expandButton, false);
  const stopSummaryToggle = (event: Event): void => {
    event.preventDefault();
    event.stopPropagation();
  };
  expandButton.addEventListener('pointerdown', stopSummaryToggle);
  expandButton.addEventListener('click', (event) => {
    stopSummaryToggle(event);
    setToolRowExpanded(handle, !handle.el.classList.contains('tool-row-expanded'));
  });

  // 模型侧通知的人话摘要（写入成本 / 复用原因 / 拆分建议）。放在 summary 里
  // 而不是 Output 面板：折叠态也要看得到——译文藏在 7000 字符的 INPUT 下面
  // 等于没有（2026-12-09 真机核对）。flex-basis:100% 让它独占一行。
  // 用 span 而不是 div：WKWebView 只把 summary 里的内联文本汇进
  // AXDisclosureTriangle 的标题，块级子元素整段不进无障碍树，GUI 冒烟就看不见
  // 这行译文（2026-12-09 实测）。换行由 CSS 的 flex-basis 负责。
  const noteEl = document.createElement('span');
  noteEl.className = 'tool-row-note';
  noteEl.hidden = true;

  head.append(...summaryItems, argsEl, statusEl, expandButton);
  summary.append(head, noteEl);

  const body = document.createElement('div');
  body.className = 'tool-row-body';

  // Scroll window for the Input/Output sections. The body's own padding (and
  // especially its bottom padding) must stay OUTSIDE this window — a padding
  // inside a scroll container sits at the END of the scrollable content, so a
  // tall Input/Output pair clipped the last terminal panel flush against the
  // frame's bottom edge (zero gap) until the user scrolled the inner body.
  const scroll = document.createElement('div');
  scroll.className = 'tool-row-scroll';
  // Follow-tail wiring for this panel's own scrollbar: while content streams
  // in (子 agent trace lines, a live command log), appendToolStreamLine keeps
  // the newest line in view — unless the user scrolled up inside the panel to
  // re-read, which unpins until the idle grace window hands the tail back.
  // The wiring goes on BOTH scrollable boxes: `.tool-row-result` has its own
  // max-height + overflow-y (the INNER box actually clips the stream once it
  // fills — the outer .tool-row-scroll stops growing at that point, so
  // following only the outer window left the result's own scrollbar parked at
  // the top with every new line below its fold), and the outer window still
  // clips whenever Input + Output together outgrow it. Each box follows its
  // own tail; a box that isn't clipping makes the write a no-op.
  // (resultEl gets its wiring below, right where it's created.)
  wireInnerFollowTail(scroll);

  const usesTerminalPanel = shouldUseTerminalPanel(toolName);

  // Input section
  const inputSection = document.createElement('div');
  inputSection.className = 'tool-row-section tool-row-input';
  if (usesTerminalPanel) inputSection.classList.add('terminal-panel');
  const inputLabel = document.createElement('div');
  inputLabel.className = 'tool-row-section-label';
  inputLabel.textContent = 'Input';
  inputSection.appendChild(inputLabel);
  fillInputSection(inputSection, args);
  // ask_user / present_options 的入参是给用户看的卡片，不是要被翻看的 JSON；
  // 历史回放只该看到作答文字（Output），所以这类卡不渲染 Input 区。
  if (toolName !== ASK_USER_TOOL_NAME && toolName !== 'present_options') scroll.appendChild(inputSection);

  // Output section
  const outputSection = document.createElement('div');
  outputSection.className = 'tool-row-section tool-row-output';
  if (usesTerminalPanel) {
    outputSection.classList.add('terminal-panel');
  }
  const outputLabel = document.createElement('div');
  outputLabel.className = 'tool-row-section-label';
  outputLabel.textContent = 'Output';
  const resultEl = document.createElement('div');
  resultEl.className = 'tool-row-result';
  // The inner box's own tail wiring — see the comment at the outer window's
  // wiring above for why BOTH boxes need it.
  wireInnerFollowTail(resultEl);
  // Live "waiting for output" placeholder inside the Output panel — a blinking
  // terminal cursor is unmissable right where the user looks for the result.
  // finalizeToolRow clears it (resultEl.innerHTML = ''); markToolRowStopped
  // clears it too.
  const waiting = document.createElement('div');
  waiting.className = 'tool-row-waiting';
  const waitingText = document.createElement('span');
  waitingText.className = 'waiting-text';
  // Tool-aware "what is happening right now" text (正在写入 … / 正在搜索 …)
  // instead of a generic 等待输出 — refreshed with the final args by
  // updateToolRowArgs once the id-bearing tool-call chunk arrives.
  waitingText.textContent = pendingActionLabel(toolName, args);
  const waitingDots = document.createElement('span');
  waitingDots.className = 'waiting-dots';
  const termCursor = document.createElement('span');
  termCursor.className = 'term-cursor';
  waiting.append(waitingText, waitingDots, termCursor);
  resultEl.appendChild(waiting);
  outputSection.appendChild(outputLabel);
  outputSection.appendChild(resultEl);
  scroll.appendChild(outputSection);

  body.appendChild(scroll);

  details.append(summary, body);
  wrapper.appendChild(details);

  // Open every row from the moment it appears, so the user can follow the
  // input/output as it executes; clicking the summary still toggles it.
  if (shouldExpandToolRowInitially(toolName)) details.open = true;

  const handle: ToolRowHandle = { el: wrapper, details, statusEl, argsEl, inputSection, resultEl, expandButton, noteEl, toolName, scrollEl: scroll };
  startElapsedTicker(handle);
  return handle;
}

// ── Pending heartbeat (elapsed seconds next to the spinner) ──
// A ticking elapsed-time indicator next to the pending spinner. A silent,
// long-running command (npm/bun/pip install) otherwise reads as frozen — the
// spinner and blinking cursor never change, and the waiting placeholder is
// removed the moment the first line streams. The bare "Ns / Nm Ns" counter
// (no textual prefix — user feedback 2026-09-21) advances every second
// regardless of output, so the row is visibly alive. It's plain
// text (not a CSS animation), so it still works under prefers-reduced-motion,
// where the project suppresses every animation. Guarded on window so the bun
// DOM tests (no window) never start a leaked interval.

function formatElapsedSince(startedAt: number): string {
  // 计时裸显（不带「已运行」前缀）：卡片 header 上转圈圈旁边跟着的只是
  // 秒表本身，用户反馈三个字是噪音（2026-09-21）。
  const total = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
  if (total < 60) return `${total}s`;
  const m = Math.floor(total / 60);
  if (m < 60) return `${m}m ${total % 60}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

function stopElapsedTicker(row: ToolRowHandle): void {
  if (row.elapsedTimer !== undefined) {
    row.elapsedTimer();
    row.elapsedTimer = undefined;
  }
}

function startElapsedTicker(handle: ToolRowHandle): void {
  if (typeof window === 'undefined' || typeof window.setInterval !== 'function') return;
  const startedAt = Date.now();
  const elapsed = document.createElement('span');
  elapsed.className = 'tool-row-elapsed';
  handle.statusEl.appendChild(elapsed);
  const tick = (): void => {
    // Self-terminating: if the row ever leaves the pending state without an
    // explicit cleanup, stop instead of mutating a dead row forever.
    if (!handle.details.classList.contains('pending')) {
      stopElapsedTicker(handle);
      return;
    }
    elapsed.textContent = formatElapsedSince(startedAt);
  };
  tick();
  // P2-4（2026-11-13 性能审计）：并入共享心跳，N 个并发子 agent 不再是 N 个
  // 独立 interval。
  handle.elapsedTimer = startHeartbeat(1000, tick);
}

function setToolRowExpandedLabel(button: HTMLButtonElement, expanded: boolean): void {
  const label = expanded ? '还原卡片大小' : '放大到整行';
  button.title = label;
  button.setAttribute('aria-label', label);
  button.setAttribute('aria-pressed', String(expanded));
  button.innerHTML = expanded
    ? '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M9 3H3v6M3 3l6 6M15 21h6v-6M21 21l-6-6"/></svg>'
    : '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M3 9V3h6M3 3l6 6M21 15v6h-6M21 21l-6-6"/></svg>';
}

// Per-row cleanup for the in-flight FLIP transition (transitionend listener +
// fallback timeout). Cancelling the previous cleanup before starting a new
// animation stops a stale timeout from snapping a newer animation mid-flight
// when the maximize/collapse button is clicked rapidly. WeakMap keys are
// weakly held, so rows removed mid-animation are GC'd without extra work.
const flipAnimations = new WeakMap<HTMLElement, () => void>();

export function setToolRowExpanded(row: ToolRowHandle, expanded: boolean): void {
  const el = row.el;
  if (el.classList.contains('tool-row-expanded') === expanded) return;

  // FLIP the width/height change: capture the row's box, toggle the class
  // (grid-column 1/-1 + taller scroll window), then invert the layout delta
  // as a transform so maximize/collapse eases instead of snapping. CSS can't
  // transition grid-column, so the motion lives here in JS.
  const canAnimate = typeof el.getBoundingClientRect === 'function'
    && typeof matchMedia === 'function'
    && !matchMedia('(prefers-reduced-motion: reduce)').matches;

  // Cancel any in-flight animation (and its pending cleanup) and snap to the
  // true layout box so rapid re-clicks measure cleanly instead of stacking
  // transforms or letting a stale timeout wipe a newer animation.
  if (canAnimate) {
    flipAnimations.get(el)?.();
    flipAnimations.delete(el);
    el.style.transition = 'none';
    el.style.transform = '';
    el.style.transformOrigin = '';
    void el.offsetWidth;
    el.style.transition = '';
  }

  const first = canAnimate ? el.getBoundingClientRect() : null;

  // Promote the row to its own compositor layer BEFORE the layout change so
  // the layer is born in the pre-toggle (collapsed) state. Creating it after
  // the grid reflow makes WKWebView rasterize the FINAL expanded box first and
  // paint one untransformed frame — the visible "闪一下" flash on macOS. The
  // already-promoted layer just re-rasterizes in place when the class toggles.
  if (canAnimate) {
    el.style.willChange = 'transform';
    el.style.backfaceVisibility = 'hidden';
  }

  el.classList.toggle('tool-row-expanded', expanded);
  setToolRowExpandedLabel(row.expandButton, expanded);

  if (first && first.width > 0 && first.height > 0) {
    const last = el.getBoundingClientRect();
    const dx = first.left - last.left;
    const dy = first.top - last.top;
    const sx = first.width / last.width;
    const sy = first.height / last.height;
    const moved = Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5
      || Math.abs(sx - 1) > 0.005 || Math.abs(sy - 1) > 0.005;
    if (moved) {
      // Force GPU transforms (translate3d/scale3d). A long terminal output is
      // a heavy subtree; without the layer hint WKWebView repaints it on the
      // first frame and the maximize/collapse ease visibly stutters.
      el.style.transformOrigin = 'top left';
      el.style.transform = `translate3d(${dx}px, ${dy}px, 0) scale3d(${sx}, ${sy}, 1)`;
      void el.offsetWidth;
      el.style.transition = 'transform 0.32s var(--ease-out)';
      el.style.transform = 'translate3d(0, 0, 0) scale3d(1, 1, 1)';
      let timer: ReturnType<typeof setTimeout>;
      const onEnd = (event: TransitionEvent): void => {
        if (event.target !== el || event.propertyName !== 'transform') return;
        finish();
      };
      const finish = (): void => {
        el.removeEventListener('transitionend', onEnd);
        clearTimeout(timer);
        el.style.transition = '';
        el.style.transform = '';
        el.style.transformOrigin = '';
        el.style.willChange = '';
        el.style.backfaceVisibility = '';
        if (flipAnimations.get(el) === finish) flipAnimations.delete(el);
      };
      timer = setTimeout(finish, 360);
      el.addEventListener('transitionend', onEnd);
      flipAnimations.set(el, finish);
    } else if (canAnimate) {
      // No measurable layout delta (already full-width) — drop the layer hint
      // so the row is never left permanently promoted.
      el.style.willChange = '';
      el.style.backfaceVisibility = '';
    }
  } else if (canAnimate) {
    el.style.willChange = '';
    el.style.backfaceVisibility = '';
  }
}

export function isToolRowExpanded(row: ToolRowHandle): boolean {
  return row.el.classList.contains('tool-row-expanded');
}

export function updateToolRowArgs(
  row: ToolRowHandle,
  toolName: string,
  args: Record<string, unknown>,
  refreshInput = true,
): void {
  row.argsEl.textContent = formatToolArgsSummary(toolName, args);
  row.argsEl.title = row.argsEl.textContent;
  // Refresh the pending label as the streamed args converge: a write row
  // created before its args arrived upgrades from "正在写入文件…" to
  // "正在写入 src/foo.ts（12.3 KB）" the moment path + content are known.
  // Cheap (text node only), so it runs on every delta regardless of
  // refreshInput.
  if (row.details.classList.contains('pending')) {
    const waitingText = row.resultEl.querySelector('.tool-row-waiting .waiting-text');
    if (waitingText) waitingText.textContent = pendingActionLabel(toolName, args);
  }
  // Streaming deltas skip the Input-body rebuild: re-creating every field (and
  // re-running path-linkification over a multi-KB content arg) on each token
  // is what froze the UI mid-stream. The body is filled on row creation and on
  // the id-bearing `tool_call` / `done` chunk (see chat.ts TokenDelta).
  if (refreshInput) fillInputSection(row.inputSection, args);
}

export function finalizeToolRow(row: ToolRowHandle, meta: ToolRowResultMeta): void {
  stopElapsedTicker(row);
  // 可重入（后台委派：先挂起态、结算到达后同卡再结一次）：上一次的态类必须
  // 先清干净，否则一张卡会同时带 paused 与 success。
  row.details.classList.remove('pending', 'paused', 'stopped', 'success', 'failure');
  row.details.title = '';
  // 分支中断（暂停/停掉一支子 agent）走静音结算：灰态 + ⏸/⏹，不染红、
  // 不打 ✗——用户自己的决定不是错误（2026-09-25 复测）。
  if (meta.deferred) {
    // 挂起 ≠ 完成：中性灰态 + 明说还在后台跑，避免「绿✓完成但活还没干」。
    row.details.classList.add('paused');
    row.statusEl.textContent = '⏳ 后台运行中';
  } else if (meta.interrupted) {
    // 进程退出带走的后台支：产出永远不会来，续跑靠同参重派（断点还在）。
    // 灰色而非红色——这是宿主事实，不是这支活干坏了。
    row.details.classList.add('paused');
    row.statusEl.textContent = '⛔ 已中断 · 产出未回来';
    row.details.title = '主进程退出时这支还在跑，产出没有回来；重派同一任务会从断点续跑';
  } else if (meta.outcome) {
    row.details.classList.add(meta.outcome);
    // 出生即拦（委派起飞闸）与跑过再停要一眼分得开：合成取消结果
    // duration=0、代理从未出生，状态行直说「未派出·已取消」——一张灰色
    // 委派卡光秃秃一个 ⏹ 会被读成"三个都派了"（2026-09-26 用户复测）。
    // 暂停卡的 0ms 同理是噪音（回放重建的孤儿卡拿不到真实时长）——裸 ⏸。
    row.statusEl.textContent = meta.outcome === 'paused'
      ? meta.duration > 0 ? `⏸ ${formatDuration(meta.duration)}` : '⏸'
      : meta.duration === 0 ? '⏹ 未派出·已取消' : '⏹';
  } else {
    row.details.classList.add(meta.success ? 'success' : 'failure');
    row.statusEl.textContent = `${meta.success ? '✓' : '✗'} ${formatDuration(meta.duration)}`;
    // Failed rows carry the reason as a hover tooltip so the error is readable
    // even when the row is collapsed (the Output panel stays expandable).
    if (!meta.success && meta.resultText) {
      row.details.title = meta.resultText.slice(0, 300);
    }
  }

  // 折叠态摘要行：有译文就显示，重入结算时旧译文必须清掉（同一张卡可能先
  // 挂起后结算，不能留着上一轮的提醒）。
  if (meta.noteLabel) {
    row.noteEl.textContent = meta.noteLabel;
    row.noteEl.hidden = false;
  } else {
    row.noteEl.textContent = '';
    row.noteEl.hidden = true;
  }

  // Result body (clear first so double-invocation never duplicates output)
  row.resultEl.innerHTML = '';
  // Subagent interior trace: re-render the lines the card streamed live so
  // finalize never visibly shrinks the panel (the wipe above clears them).
  // Session replay (main.ts passes the persisted ToolExecMeta straight here)
  // gets the identical narrative for free.
  if (meta.subagentTrace?.length) {
    const lines = meta.subagentTrace.slice(-MAX_LIVE_STREAM_LINES);
    row.resultEl.dataset.streamLines = String(lines.length);
    for (const line of lines) {
      const div = document.createElement('div');
      // Our own formatter prefixes failures with ✗ — keep the stderr identity
      // so a broken delegation reads as an error at a glance.
      div.className = line.startsWith('✗') ? 'tool-row-stream-line stderr' : 'tool-row-stream-line';
      appendHighlightSegments(div, line);
      row.resultEl.appendChild(div);
    }
  }
  if (meta.success && meta.resultKind === 'search' && meta.resultItems?.length) {
    const list = document.createElement('ol');
    list.className = 'search-result-list';
    meta.resultItems.slice(0, 8).forEach((r) => {
      const li = document.createElement('li');
      li.className = 'search-result-item';
      const titleLink = document.createElement('a');
      titleLink.href = r.url;
      titleLink.target = '_blank';
      titleLink.rel = 'noopener noreferrer';
      titleLink.textContent = r.title;
      titleLink.className = 'search-result-title';
      li.appendChild(titleLink);
      const snippet = document.createElement('div');
      snippet.className = 'search-result-snippet';
      snippet.textContent = r.snippet;
      li.appendChild(snippet);
      const url = document.createElement('a');
      url.href = r.url;
      url.target = '_blank';
      url.rel = 'noopener noreferrer';
      url.textContent = r.url;
      url.className = 'search-result-url';
      li.appendChild(url);
      list.appendChild(li);
    });
    row.resultEl.appendChild(list);
    if (meta.resultItems.length > 8) {
      const more = document.createElement('div');
      more.className = 'search-result-more';
      more.textContent = `+${meta.resultItems.length - 8} more results`;
      row.resultEl.appendChild(more);
    }
  } else if (meta.resultKind === 'image' && meta.resultImages?.length) {
    // Image cards need room: the default 240px Output cap would crop a
    // portrait image. The row-level class lifts the cap for this result.
    row.details.classList.add('image-result');
    row.resultEl.appendChild(renderImageGallery(meta.resultImages, meta.resultText));
  } else if (meta.resultKind === 'diff' && meta.resultDiff?.rows.length) {
    // edit/write 的红绿 diff 卡。原文案(Replaced N occurrence(s) + 撤销提示)
    // 仍以小字缀底——撤销提示混在那句话里,不能丢。
    row.details.classList.add('diff-result');
    renderToolDiff(row.resultEl, meta.resultDiff);
    if (meta.resultText) {
      const note = document.createElement('div');
      note.className = 'tool-diff-note';
      note.textContent = meta.resultText;
      row.resultEl.appendChild(note);
    }
  } else if (row.toolName === ASK_USER_TOOL_NAME && meta.resultText) {
    // 作答是对话文字，不是命令输出：用正文排版（保留换行），会话回放同款。
    const answer = document.createElement('div');
    answer.className = 'ask-user-answer';
    answer.textContent = meta.resultText;
    row.resultEl.appendChild(answer);
  } else if (meta.resultText) {
    const pre = document.createElement('pre');
    pre.className = meta.resultKind === 'fetch' ? 'fetch-preview' : 'tool-result-preview';
    if (row.toolName === 'code_searcher') {
      pre.textContent = formatCodeSearchPreview(meta.resultText);
    } else {
      // JSON/YAML output (cat package.json, read_file of a config, an API
      // payload) renders pretty-printed + highlighted. Bash output that is
      // NOT structured keeps its live stream highlight so the panel doesn't
      // flatten to monochrome the moment the command finishes — same
      // tokenizer + step detection as the streaming lines, applied per line.
      // Session replay (main.ts) goes through here too, so restored rows
      // render identically.
      const structured = formatStructuredText(meta.resultText);
      if (structured) {
        renderStructured(pre, structured.language, structured.formatted);
      } else if (row.toolName === 'execute_command' || row.toolName === 'bash_executor') {
        // bash_executor reports a terminal command's conclusion — highlight it
        // like live execute_command output so its body matches the unified
        // console look (build-step tints, % / ✓ / error tokens) instead of
        // falling back to monochrome plain text.
        appendHighlightedResult(pre, meta.resultText);
      } else {
        pre.textContent = meta.resultText;
      }
    }
    row.resultEl.appendChild(pre);
    // File paths in tool output (search hits, git status, listings) open on click.
    linkifyPaths(row.resultEl);
    // Do not change the open state here. Every row starts open, and preserving
    // the native details state lets the user's collapse/reopen choice win even
    // when a result arrives asynchronously.
  } else if (meta.success && isSubagentTool(row.toolName) && !meta.outcome) {
    // Subagent success with no text payload: the engine's finalOutput is empty
    // when the sub-agent's last round issued tool calls (content = ""), so
    // finalize gets nothing to render. An EMPTY Output panel next to a green
    // rail card reads as a desync bug — show the handoff explicitly instead.
    // Interrupted settlements (outcome ⏸/⏹) are excluded: their "success" is
    // the user's own pause/stop, not a delivery — the archived-progress note
    // from the trace line already says what happened, and an extra
    // "已完成，未产出文本结果" would contradict it.
    const note = document.createElement('div');
    note.className = 'tool-result-empty';
    note.textContent = '子 Agent 已完成，未产出文本结果 —— 结论已直接交给主 agent 汇总。';
    row.resultEl.appendChild(note);
  }
}

/**
 * One human line of subagent interior activity for the delegation card's
 * Output panel — live via SubagentActivity events, replay via subagentTrace.
 * `state` transitions (THINK/OBSERVE churn) are deliberately skipped: they'd
 * flood the trace without saying anything the tool lines don't already say.
 */
export function formatSubagentTraceLine(e: SubagentActivityEvent): string | null {
  const who = e.agentName || 'subagent';
  // 分支级继续（第 2 期第三刀）：血缘号——同参重派命中断点的这次委派带
  // 「续跑」标记，行文从第一行就说清它不是从头跑（数据来自 onStart 的
  // resumed，随 trace 行落盘，重放同形）。
  // 刀 4（第 3 期）：血缘号 runCount 落盘后带次数——「第 N 次续跑」= 第
  // runCount 轮 run；旧事件/旧快照没有 runCount，退化成不带次数的老文案。
  const resumeTag = !e.resumed
    ? ''
    : e.runCount != null && e.runCount > 2
      ? `（第 ${e.runCount - 1} 次续跑·从存档断点）`
      : '（续跑·从存档断点）';
  switch (e.kind) {
    case 'start':
      return e.summary ? `▶ ${who}${resumeTag} 接活：${clipSummary(e.summary)}` : `▶ ${who}${resumeTag} 开工`;
    case 'tool':
      if (!e.toolName) return null;
      if (e.toolState === 'completed') return `✓ ${e.toolName} 完成`;
      return `→ ${e.toolName}${e.toolArgsHint ? ` ${e.toolArgsHint}` : ''}`;
    case 'done':
      return `✓ ${who} 交付${e.durationMs != null ? ` · 用时 ${formatDuration(e.durationMs)}` : ''}`;
    case 'paused':
      // 阶段 12: paused is not a failure — the archive is on disk and a
      // re-delegation resumes from it. Keep the line calm and actionable.
      return `⏸ ${who} 已暂停（进度已存档，点「继续」接着跑）`;
    case 'cancelled':
      // 分支取消（2026-09-25）：同 paused 一样静音——用户的决定不是失败，
      // 绝不能渲染成 ✗ 或冒充 ✓ 交付。（历史快照里的旧 kind，新事件走
      // branch_aborted。）
      return `⏹ ${who} 已按你的要求停止（进度已存档，重派同一任务可续）`;
    case 'branch_aborted':
      // 第 2 期第四刀：暂停与停掉共一个一等事件，结局在 outcome——按它分
      // ⏸ 与 ⏹，用户的决定不是失败。
      return e.outcome === 'paused'
        ? `⏸ ${who} 已暂停（进度已存档，点「继续」接着跑）`
        : `⏹ ${who} 已按你的要求停止（进度已存档，重派同一任务可续）`;
    case 'branch_resumed':
      // 续跑已由 start 行（▶ …（续跑·从存档断点））呈现——这里不再添重复
      // 行，只把这件事实作为一等事件交给 panel/turn 账记录。
      return null;
    case 'branch_retrying':
      // 第 2 期第四刀：自愈重试原来完全不可见——卡片亮灯的同一件事在 trace
      // 里也要有一行，否则用户只看到长时间卡住。
      return `🔄 ${who} 自愈重试${e.attempt != null ? `（第 ${e.attempt} 次）` : ''}${e.cause ? `——${clipSummary(e.cause)}` : ''}`;
    case 'steered':
      // 北极星第二步: delivery receipt for a mid-run steer — the user's own
      // bubble is already on screen; this line closes the "did it land?" loop.
      return `📨 ${who} 收到你的插话，并入它的下一步`;
    case 'waiting':
      // 模型端静默 ≥30s（免费档并发排队最常见）：明说"在等模型"，别让卡片
      // 读起来像死了。同一行随每次 tick 刷新，恢复出字后由正常行接管。
      return `⏳ ${who} 在等模型响应（可能是限流排队）——卡住会自动重试`;
    case 'error':
      // The id rides the error line: a pasted traceback or screenshot is then
      // locatable by grepping that one token in the transcript/dump.
      return `✗ ${e.agentId ? `[${e.agentId}] ` : ''}${who} 中断${e.error ? `：${clipSummary(e.error)}` : ''}`;
    default:
      return null;
  }
}

// Render terminal output with the same token highlighting used by live stream
// lines: percentages / step counters / progress bars / error-warn-success
// tokens, plus whole-line tinting for build-step headers. Newlines stay as
// text nodes so the <pre> wraps exactly like the plain-text path.
// The output is capped at MAX_LIVE_STREAM_LINES — the same bound as the live
// preview (and the same lines the user watched stream in) — so a 5000-line
// build log can't balloon the DOM; the cut tail becomes a single dimmed
// truncation notice line. Empty lines skip the wrapper span entirely.
function formatCodeSearchPreview(text: string): string {
  try {
    const payload = JSON.parse(text) as { matches?: Array<{ path?: string; line?: number; column?: number; text?: string }>; truncated?: boolean };
    if (!Array.isArray(payload.matches)) return text;
    const lines = payload.matches.slice(0, 120).map((match) =>
      `${match.path ?? '?'}:${match.line ?? 0}${match.column ? `:${match.column}` : ''}: ${match.text ?? ''}`,
    );
    if (payload.truncated) lines.push('… results truncated; refine query or scope');
    return lines.join('\n') || '(no matches)';
  } catch {
    return text;
  }
}

function appendHighlightedResult(pre: HTMLElement, text: string): void {
  const capped = truncateResultLines(text);
  const truncated = capped !== text;
  const lines = capped.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (i > 0) pre.appendChild(document.createTextNode('\n'));
    if (line === '') {
      pre.appendChild(document.createTextNode(line));
      continue;
    }
    const lineEl = document.createElement('span');
    lineEl.className = 'tool-result-line';
    if (isStepHeaderLine(line)) lineEl.classList.add('stream-step');
    // The truncation notice (always the last line when output was cut) renders
    // dimmed so it reads as a system note, not part of the command output.
    if (truncated && i === lines.length - 1) lineEl.classList.add('tool-result-truncated');
    appendHighlightSegments(lineEl, line);
    pre.appendChild(lineEl);
  }
}

export function markToolRowStopped(row: ToolRowHandle): void {
  stopElapsedTicker(row);
  row.details.classList.remove('pending');
  row.details.classList.add('stopped');
  row.statusEl.textContent = '⏹';
  // Drop the "waiting for output" placeholder. Any output that already
  // streamed into the panel stays visible — a command cut off mid-run leaves
  // its partial trace behind instead of an empty box.
  row.resultEl.querySelector('.tool-row-waiting')?.remove();
}

// Append a live stdout/stderr line to the row's Output panel while the
// command is still running (streamed from the Rust backend's
// execute_command_stream). The "waiting for output" placeholder is removed on
// the first line so it never lingers next to real output.
// Live rendering cap (MAX_LIVE_STREAM_LINES above): extremely chatty commands
// (builds, test runners) can emit thousands of lines; past this many live
// line divs we stop appending to keep the DOM bounded. The adapter keeps
// collecting every line for the full final result, so nothing is lost — only
// the live preview stops growing.

// ── Live stream line highlighting ──
// Progress-type output (percentages, step counters, progress bars) and
// status tokens (error / warning / success) get a color highlight while the
// command runs, so a scrolling build log reads at a glance instead of a wall
// of monochrome text. Pure segmenter — DOM building happens in
// appendToolStreamLine, and every piece of streamed text is inserted via
// textContent (never innerHTML), so output can't inject markup.

export type StreamHighlightClass = 'progress' | 'error' | 'warn' | 'success';

export interface StreamLineSegment {
  text: string;
  cls?: StreamHighlightClass;
}

const STREAM_HIGHLIGHT_PATTERNS: Array<{ re: RegExp; cls: StreamHighlightClass }> = [
  // Percentages: 42%, 99.9%
  { re: /\d+(?:\.\d+)?%/g, cls: 'progress' },
  // Step counters: 1/4, [2/5], (3/7)
  { re: /\d+\/\d+/g, cls: 'progress' },
  // Terminal progress bars: ████░░░░
  { re: /[█▇▆▅▄▃▂▁░▒▓]+/g, cls: 'progress' },
  { re: /error:|Error:|FAILED|failed|Failed|✗|✘/g, cls: 'error' },
  { re: /warning:|Warning:|WARN(?:ING)?|⚠/g, cls: 'warn' },
  { re: /\b(?:Success|success|Done|done|OK|ok)\b|✓|✔/g, cls: 'success' },
];

// Line-level build-step headers: marker-prefixed (`> `, `==> `, `[1/4] `, `## `)
// or starting with a common build verb. The whole line gets a step tint.
// Bracket prefixes are restricted to real step counters ([1/4]) so timestamped
// log lines like `[18:02:34] …` are NOT misread as build steps.
const STEP_PREFIX_RE = /^(?:> |==> |=== |## |\[\d+\/\d+\] |● |▶ )/;
const STEP_VERB_RE = /^(?:Building|Compiling|Installing|Fetching|Downloading|Finished|Running|Starting|Checking|Linking|Generating|Testing|Deploying|Packaging|Uploading|Copying|Cleaning|Preparing|Resolving|Extracting)\b/;

export function isStepHeaderLine(line: string): boolean {
  return STEP_PREFIX_RE.test(line) || STEP_VERB_RE.test(line);
}

/** Split a streamed line into plain + highlighted segments (in order). */
export function highlightStreamLine(line: string): StreamLineSegment[] {
  const hits: Array<{ start: number; end: number; cls: StreamHighlightClass }> = [];
  for (const { re, cls } of STREAM_HIGHLIGHT_PATTERNS) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(line)) !== null) {
      hits.push({ start: m.index, end: m.index + m[0].length, cls });
      if (m[0].length === 0) re.lastIndex += 1;
    }
  }
  // Sort by position; overlapping hits keep the first (earlier pattern wins).
  hits.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: Array<{ start: number; end: number; cls: StreamHighlightClass }> = [];
  for (const h of hits) {
    const last = merged[merged.length - 1];
    if (last && h.start < last.end) continue;
    merged.push(h);
  }
  const segs: StreamLineSegment[] = [];
  let pos = 0;
  for (const h of merged) {
    if (h.start > pos) segs.push({ text: line.slice(pos, h.start) });
    segs.push({ text: line.slice(h.start, h.end), cls: h.cls });
    pos = h.end;
  }
  if (pos < line.length) segs.push({ text: line.slice(pos) });
  return segs;
}

// Append the plain/highlighted segments of one streamed line into `parent`
// (textContent-only — streamed output can never inject markup).
function appendHighlightSegments(parent: HTMLElement, line: string): void {
  for (const seg of highlightStreamLine(line)) {
    if (seg.cls) {
      const span = document.createElement('span');
      span.className = `stream-hl-${seg.cls}`;
      span.textContent = seg.text;
      parent.appendChild(span);
    } else {
      parent.appendChild(document.createTextNode(seg.text));
    }
  }
}

// Oldest live stream line = first child wearing the class (stream lines are
// direct children of resultEl; the waiting placeholder is gone by the first
// line, and finalize replaces the whole body). A children scan instead of
// querySelector because the bun-suite fake document answers null everywhere.
function dropOldestStreamLine(parent: HTMLElement): void {
  for (const child of Array.from(parent.children)) {
    if ((child as HTMLElement).classList?.contains('tool-row-stream-line')) {
      (child as HTMLElement).remove();
      return;
    }
  }
}

export function appendToolStreamLine(row: ToolRowHandle, kind: 'stdout' | 'stderr', line: string, progress = false): void {
  // Strip ANSI escape codes / control chars on the live path too: stream lines
  // arrive from the adapter BEFORE its final stripAnsi, so a colored command
  // would otherwise garble the in-flight preview (the small-probability case).
  const clean = stripAnsi(line);
  row.resultEl.querySelector('.tool-row-waiting')?.remove();
  // A lone-`\r` progress chunk (pip/npm/bun in-place progress bars, split into
  // live updates by the Rust backend) redraws the LAST stream line instead of
  // appending — one download's ~50 redraws would otherwise flood the panel. It
  // also skips the byte counter: a redraw isn't distinct output (and must not
  // trigger the cap's head-drop below — it adds nothing).
  if (progress) {
    const last = row.resultEl.querySelector('.tool-row-stream-line:last-child') as HTMLElement | null;
    if (last) {
      // Reset identity classes: a redraw can flip stdout↔stderr or a step tint.
      last.className = kind === 'stderr' ? 'tool-row-stream-line stderr' : 'tool-row-stream-line';
      if (kind === 'stdout' && isStepHeaderLine(clean)) last.classList.add('stream-step');
      last.textContent = '';
      appendHighlightSegments(last, clean);
      followInnerTail(row.resultEl);
      followInnerTail(row.scrollEl);
      return;
    }
    // No previous line to redraw yet — fall through and append the first one.
  }
  // Counter-based cap (not a per-line DOM scan): the live preview keeps the
  // newest MAX_LIVE_STREAM_LINES lines — once full, the OLDEST line is
  // dropped to make room (same keep-the-tail rule as the trace ledger chat.ts
  // splices for finalize/replay, so the live view and the replay render the
  // same window). Freezing outright (the old behavior) meant a long-lived
  // delegation stopped showing anything new after 500 lines — the panel read
  // as stuck while the sub-agent kept working. The adapter still collects
  // every line for the full final result.
  const n = Number(row.resultEl.dataset.streamLines ?? 0);
  if (n >= MAX_LIVE_STREAM_LINES) {
    dropOldestStreamLine(row.resultEl);
  } else {
    row.resultEl.dataset.streamLines = String(n + 1);
  }
  updateLiveOutputStatus(row, kind, clean);
  const div = document.createElement('div');
  div.className = kind === 'stderr' ? 'tool-row-stream-line stderr' : 'tool-row-stream-line';
  // Step tint only on stdout — a stderr line that starts with `> ` or a build
  // verb must keep its red error identity, not get overridden to the step color.
  if (kind === 'stdout' && isStepHeaderLine(clean)) div.classList.add('stream-step');
  appendHighlightSegments(div, clean);
  row.resultEl.appendChild(div);
  // 尾随滚动：卡片自己的面板跟着最新内容走（用户在面板里向上翻了先让位，
  // 空闲超过宽限窗自动续跟）——resultEl 是流式内容真正装满后开始内滚的
  // 容器，scrollEl 是 Input+Output 一起超出时的外窗，两个都跟。
  followInnerTail(row.resultEl);
  followInnerTail(row.scrollEl);
}

// ── Generated-image gallery (generate_image tool results) ──
// ChatGPT/Gemini-style picture cards: each image renders as an <img> with a
// download button and click-to-enlarge lightbox. One image fills the row; two
// or more sit side by side (mirroring the SVG gallery grid).

export function imageExtension(mimeType: string): string {
  if (mimeType === 'image/jpeg') return 'jpg';
  if (mimeType === 'image/webp') return 'webp';
  if (mimeType === 'image/gif') return 'gif';
  return 'png';
}

export function imageDefaultName(prompt: string | undefined, index: number, mimeType: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const base = (prompt ?? 'generated-image')
    .slice(0, 40)
    .replace(/[^\w\u4e00-\u9fa5-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    || 'generated-image';
  return `${base}-${index + 1}-${stamp}.${imageExtension(mimeType)}`;
}

/** Download one generated image: native save dialog in Tauri (plugin-dialog +
 * save_file_binary), browser anchor download otherwise. */
async function downloadImage(image: GeneratedImage, index: number, prompt?: string): Promise<void> {
  const name = imageDefaultName(prompt, index, image.mimeType);
  if (isTauriRuntime()) {
    try {
      const { save } = await import('@tauri-apps/plugin-dialog');
      const path = await save({
        defaultPath: name,
        filters: [{ name: 'Image', extensions: [imageExtension(image.mimeType)] }],
      });
      if (!path) return;
      const { invoke } = await import('@tauri-apps/api/core');
      if (image.path) {
        // Disk-backed generation: fetch the bytes back over asset:// (same
        // origin the <img> uses) instead of keeping a base64 copy in memory.
        const res = await fetch(assetUrlFor(image.path));
        if (!res.ok) throw new Error(`fetch failed: ${res.status}`);
        const blob = await res.blob();
        const dataUrl = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result as string);
          reader.onerror = () => reject(new Error('read failed'));
          reader.readAsDataURL(blob);
        });
        await invoke('save_file_binary', { path, dataBase64: dataUrl.slice(dataUrl.indexOf(',') + 1) });
        return;
      }
      const comma = (image.dataUrl ?? '').indexOf(',');
      if (comma > 0 && (image.dataUrl ?? '').startsWith('data:')) {
        await invoke('save_file_binary', { path, dataBase64: (image.dataUrl ?? '').slice(comma + 1) });
        return;
      }
      // https URL payload — let the WebView download it directly.
    } catch {
      /* fall through to the anchor path */
    }
  }
  const a = document.createElement('a');
  a.href = generatedImageSrc(image);
  a.download = name;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

// One lightbox at a time; releasing the previous overlay's listeners prevents
// leaks when images are enlarged repeatedly.
let activeImageLightboxCleanup: (() => void) | null = null;

function openImageLightbox(dataUrl: string, alt: string): void {
  activeImageLightboxCleanup?.();
  const overlay = document.createElement('div');
  overlay.className = 'image-lightbox';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-label', alt);
  const img = document.createElement('img');
  img.className = 'image-lightbox-img';
  img.src = dataUrl;
  img.alt = alt;
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'image-lightbox-close';
  close.title = '关闭';
  close.setAttribute('aria-label', '关闭');
  close.innerHTML = '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>';
  overlay.append(img, close);
  const onKey = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') cleanup();
  };
  function cleanup(): void {
    activeImageLightboxCleanup = null;
    document.removeEventListener('keydown', onKey);
    overlay.remove();
  }
  close.addEventListener('click', cleanup);
  overlay.addEventListener('mousedown', (e) => {
    if (e.target === overlay) cleanup();
  });
  document.addEventListener('keydown', onKey);
  document.body.appendChild(overlay);
  activeImageLightboxCleanup = cleanup;
}

// Generated images arrive as either a legacy inline dataUrl (old snapshots,
// disk-write fallback) or a content-addressed disk path (new generations) —
// the path renders through asset:// so the MB-scale base64 never re-enters
// the DOM or a replay.
function generatedImageSrc(image: GeneratedImage): string {
  if (image.path) return assetUrlFor(image.path);
  return image.dataUrl ?? '';
}

function renderImageGallery(images: GeneratedImage[], prompt?: string): HTMLElement {
  const gallery = document.createElement('div');
  gallery.className = images.length > 1 ? 'image-gallery' : 'image-gallery single';
  images.forEach((image, index) => {
    const card = document.createElement('figure');
    card.className = 'image-card';
    const src = generatedImageSrc(image);
    const img = document.createElement('img');
    img.className = 'generated-image';
    // P2-3：尺寸来自 Rust 的字节头嗅探。写宽高属性后浏览器在图片下载完成
    // 之前就按同一比例算出 height:auto 的高度（CSS width:100%），恢复带生成
    // 图的长会话时不再先把下方内容顶上去又拉回来。旧快照没有尺寸 → 属性不写，
    // 退回原来的「加载后才知道多大」。
    if (image.width && image.height) {
      img.width = image.width;
      img.height = image.height;
    }
    img.src = src;
    img.alt = prompt ? `${prompt}（图 ${index + 1}）` : `生成图片 ${index + 1}`;
    img.loading = 'lazy';
    img.decoding = 'async';
    img.addEventListener('click', () => openImageLightbox(src, img.alt));
    const download = document.createElement('button');
    download.type = 'button';
    download.className = 'image-download-btn';
    download.title = '下载图片';
    download.setAttribute('aria-label', '下载图片');
    download.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>';
    download.addEventListener('click', (e) => {
      e.stopPropagation();
      void downloadImage(image, index, prompt);
    });
    const caption = document.createElement('figcaption');
    caption.className = 'image-card-meta';
    caption.textContent = `${image.mimeType.replace('image/', '').toUpperCase()} · ${formatBytes(image.sizeBytes || 0)}`;
    card.append(img, download, caption);
    gallery.appendChild(card);
  });
  return gallery;
}

function formatDuration(ms: number): string {
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`;
  return `${ms}ms`;
}
