// src/shared/conventions.ts
// Three-layer AGENTS.md loading for Pure.
//   - app layer: the product default shipped with the app
//     (templates/default-agents.md → DEFAULT_AGENTS_MD); it is the baseline.
//   - global layer: `~/.pure/AGENTS.md`, seeded from the app default on first
//     run, user-editable, overrides the app layer.
//   - workspace layer: <workspace>/AGENTS.md, OPTIONAL (may not exist);
//     overrides both.
// Merge rule (override + inherit): for the SAME constraint (a section sharing
// the same normalized heading) the CHILD level OVERRIDES the parent ("black
// over white"); constraints present in only one layer are inherited as-is.
// Sections unique to either layer are kept.
// Every merge can report what happened (which layer a section came from, which
// section a child layer replaced) — see loadMergedConventionsWithDiagnostics.
// File I/O is kept out of the pure surface so this module can be imported by the
// renderer. The node loader uses a dynamic import, so the module is safe to
// bundle for the browser (and is never invoked there).

import { DEFAULT_AGENTS_MD } from './defaultAgentsMd';

export interface ConventionsRoots {
  /** Application space root — where the default AGENTS.md ships. When omitted,
   * the app layer is the baked DEFAULT_AGENTS_MD (never the current directory:
   * this repo's own AGENTS.md is dev conventions, not the product default). */
  appSpaceRoot?: string | null;
  /** Explicit app-layer text; wins over both appSpaceRoot and the baked
   * default. Pass null to disable the app layer entirely. */
  appText?: string | null;
  /** Global user root — `~/.pure`, holding an OPTIONAL, user-editable
   * AGENTS.md that seeds from the app default on first run and overrides the
   * app layer (but is itself overridden by the workspace layer). */
  globalUserRoot?: string | null;
  /** User workspace root — may or may not contain an AGENTS.md. */
  userSpaceRoot?: string | null;
  /** This turn's text; paths mentioned in it pull in the AGENTS.md of the
   * directories they live in (monorepo: `packages/web/AGENTS.md`). */
  nestedFrom?: string | null;
}

export type ConventionsLayerName = 'app' | 'global' | 'workspace' | 'nested';

export interface ConventionsLayerReport {
  name: ConventionsLayerName;
  /** Where the layer was read from, or a marker describing why it is absent. */
  source: string;
  present: boolean;
  sections: string[];
  chars: number;
}

/** Per-section scope: `<!-- paths: src/ui/**  src/engine/** -->` on the line
 * above a heading marks the section as applying only to those paths. The
 * merged text carries a one-line 生效范围 note so the model can tell a
 * UI-only rule from a repo-wide one; callers that know which files a turn
 * touches can also filter with mergeLayers(layers, { paths }). */
const SCOPE_DIRECTIVE = /^<!--\s*paths?\s*:\s*(.+?)\s*-->$/i;

/** Soft budgets. Not hard limits: crossing them prints a warning in
 * `agents:show` and once per CLI process, because every char here is paid on
 * every request. */
export const CONVENTIONS_LAYER_BUDGET = 8_000;
export const CONVENTIONS_TOTAL_BUDGET = 16_000;

function parseScope(line: string): string[] | null {
  const m = SCOPE_DIRECTIVE.exec(line.trim());
  if (!m) return null;
  const paths = m[1]
    .split(/[\s,]+/)
    .map((p) => p.trim())
    .filter(Boolean);
  return paths.length > 0 ? paths : null;
}

/** Glob-ish scope match against a repo-relative path: `src/ui/**` matches
 * everything under a directory, `docs/*.md` stays single-level, and a
 * mid-pattern double star matches any depth. Deliberately simple: a scope is
 * a hint, not a sandbox. */
export function scopeMatchesPath(scope: string, file: string): boolean {
  const norm = file.replace(/\\/g, '/').replace(/^\.\//, '');
  const cleaned = scope.replace(/\\/g, '/').replace(/^\.\//, '').trim();
  // Built char by char: the wildcards must survive the literal escaping.
  let pattern = '';
  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (ch === '*') {
      if (cleaned[i + 1] === '*') {
        i++;
        if (cleaned[i + 1] === '/') {
          i++;
          pattern += '(?:.*/)?';
        } else {
          pattern += '.*';
        }
      } else {
        pattern += '[^/]*';
      }
      continue;
    }
    pattern += /[.+^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
  }
  try {
    return new RegExp(`^${pattern}`).test(norm);
  } catch {
    return false;
  }
}

function scopeApplies(paths: string[], files: string[]): boolean {
  return paths.some((scope) => files.some((file) => scopeMatchesPath(scope, file)));
}

/** Version marker in the product default template. Metadata: stripped before
 * merging and never shown to the model. Bumping it is what tells an existing
 * `~/.pure/AGENTS.md` that a newer default exists. */
const DEFAULT_VERSION_MARKER = /^\s*<!--\s*pure:default\s+version=(\d+)\s*-->\s*$/i;

export function defaultVersionOf(text: string | null | undefined): number {
  if (!text) return 0;
  for (const line of text.split(/\r?\n/)) {
    const m = DEFAULT_VERSION_MARKER.exec(line);
    if (m) return Number(m[1]);
  }
  return 0;
}

/** Drop version-marker lines from a conventions text. */
export function stripDefaultMarkers(text: string | null | undefined): string {
  if (!text) return '';
  return text
    .split(/\r?\n/)
    .filter((line) => !DEFAULT_VERSION_MARKER.test(line))
    .join('\n');
}

export type SectionMergeMode = 'override' | 'append';

/** Per-section merge directive: a line IMMEDIATELY above the heading makes the
 * child layer ADD to the parent section instead of replacing it. Written as an
 * HTML comment so it is invisible in rendered markdown.
 *    <!-- merge: append -->
 *    ## 语言
 * Without it a child section replaces the parent one (the default). */
const APPEND_DIRECTIVE = /^<!--\s*(?:pure:)?merge:\s*append\s*-->\s*$/i;

export interface ConventionsOverride {
  /** Normalized section key (heading text). */
  section: string;
  from: ConventionsLayerName;
  by: ConventionsLayerName;
  /** `override` replaced the parent body; `append` kept it and added to it. */
  mode: SectionMergeMode;
  /** Chars of the parent body this layer replaced (override only). */
  replacedChars: number;
}

export interface ConventionsAppend {
  section: string;
  by: ConventionsLayerName;
}

export interface ConventionsScope {
  section: string;
  by: ConventionsLayerName;
  paths: string[];
}

export interface ConventionsImport {
  /** File whose line pulled the import in. */
  from: string;
  /** Absolute path of the imported file. */
  file: string;
  chars: number;
  depth: number;
}

export interface ConventionsFilteredScope {
  section: string;
  by: ConventionsLayerName;
  /** Declared scope patterns on the section. */
  paths: string[];
  /** Why it was excluded from this merge. */
  reason: string;
}

export interface ConventionsDiagnostics {
  layers: ConventionsLayerReport[];
  /** Child layers replacing a section an earlier layer already defined. */
  overrides: ConventionsOverride[];
  /** Sections only a child layer defines. */
  appends: ConventionsAppend[];
  /** Files pulled in by `@path/to/file.md` lines. */
  imports: ConventionsImport[];
  /** Scoped sections that remained in the merged result (matched the provided
   *  paths, or kept because no path filter was applied). */
  scopes: ConventionsScope[];
  /** Scoped sections excluded by path filtering, with reason. */
  filteredScopes: ConventionsFilteredScope[];
  /** Paths used for section-scope filtering, when the caller provided them. */
  pathContext?: { paths: string[] };
  /** Soft-budget warnings (a layer or the merged text got too big). */
  warnings: string[];
  mergedChars: number;
  mergedSections: number;
}

export interface MergedConventions {
  text: string;
  diagnostics: ConventionsDiagnostics;
}

let appSpaceRootOverride: string | null = null;

/** Override the application-space root (e.g. Tauri resourceDir at app bootstrap).
 * When unset, getAppSpaceRoot() falls back to process.cwd(). */
export function setAppSpaceRoot(root: string | null): void {
  appSpaceRootOverride = root ?? null;
}

export function getAppSpaceRoot(): string {
  return appSpaceRootOverride ?? process.cwd();
}

/** Normalize a heading into a merge key. Numbering, case, trailing
 * punctuation and inner whitespace are ignored so `## 1. 语言`,
 * `## 语言` and `## 语言：` are the SAME constraint — otherwise renumbering
 * a section silently turns an override into a duplicate.
 * Kept CJK-safe: only ASCII casefold, letters/digits are never stripped. */
export function sectionKey(heading: string): string {
  return heading
    .replace(/^#{1,6}\s+/, '')
    .replace(/^\s*(?:\d+(?:\.\d+)*[.、)]?|[（(]\d+[)）]|[一二三四五六七八九十]+[、.])\s*/u, '')
    .replace(/[\s:：.。,，;；]+$/u, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** Split a markdown conventions doc into ordered sections keyed by heading text.
 * A leading block before the first heading uses the empty key. `mode` is the
 * per-section merge mode declared by an `<!-- merge: append -->` directive. */
export function splitSections(
  text: string,
): { key: string; body: string; mode: SectionMergeMode; paths: string[] }[] {
  const lines = text.split(/\r?\n/);
  const out: { key: string; body: string; mode: SectionMergeMode; paths: string[] }[] = [];
  let key = '';
  let mode: SectionMergeMode = 'override';
  let paths: string[] = [];
  let buf: string[] = [];
  const flush = () => {
    if (buf.length > 0) {
      out.push({ key, body: buf.join('\n').trim(), mode, paths });
      buf = [];
    }
  };
  for (const line of lines) {
    const m = /^#{1,6}\s+(.*\S)\s*$/.exec(line);
    if (m) {
      // Directives bind to the heading directly below them: scan back past
      // blank lines, and drop each directive line so it never reaches the model.
      let nextMode: SectionMergeMode = 'override';
      let nextPaths: string[] = [];
      for (let i = buf.length - 1; i >= 0; i--) {
        const raw = buf[i].trim();
        if (!raw) continue;
        if (APPEND_DIRECTIVE.test(raw)) {
          nextMode = 'append';
          buf.splice(i, 1);
          continue;
        }
        const scope = parseScope(raw);
        if (scope) {
          nextPaths = scope;
          buf.splice(i, 1);
          continue;
        }
        break;
      }
      flush();
      key = sectionKey(m[1]);
      mode = nextMode;
      paths = nextPaths;
      buf = [line];
    } else {
      buf.push(line);
    }
  }
  flush();
  return out;
}

/** Drop a body's leading heading line — appended content keeps the parent's
 * heading, so the child's copy of it would otherwise print twice. */
function bodyWithoutHeading(body: string): string {
  return body.replace(/^#{1,6}[^\n]*\n?/, '').trim();
}

/** One layer handed to `mergeLayers`: who it is, where it came from, and its
 *  raw text. Exported so renderer-side callers (the GUI assembles its layers
 *  itself, through the same fold) can build the list without a cast. */
export interface MergeInput {
  name: ConventionsLayerName;
  source: string;
  text: string | null;
}

/** `@path/to/file.md` on its own line pulls another conventions file in at
 * load time — the monorepo case where five packages share one rules file.
 * Fenced code blocks are ignored, imports are confined to the layer root, and
 * depth/cycles are bounded so one file cannot pull the whole disk in. */
const IMPORT_LINE = /^@(\S+\.md)$/i;
export const MAX_IMPORT_DEPTH = 3;

const isAbsolutePath = (p: string): boolean => p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p);

const normSlashes = (p: string): string => p.replace(/\\/g, '/');

function joinPath(dir: string, rel: string): string {
  if (isAbsolutePath(rel)) return rel;
  if (!dir || dir === '.') return rel;
  return `${dir.replace(/\/+$/, '')}/${rel}`;
}

/** Collapse `.` / `..` / duplicate slashes, keeping an absolute root intact. */
function cleanPath(p: string): string {
  const drive = /^[A-Za-z]:/.exec(p)?.[0] ?? '';
  const absolute = isAbsolutePath(p);
  const body = absolute ? p.slice(drive.length || 1) : p;
  const parts: string[] = [];
  for (const part of body.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (parts.length > 0) parts.pop();
      continue;
    }
    parts.push(part);
  }
  if (!absolute) return parts.join('/') || '.';
  const joined = `${drive}/${parts.join('/')}`.replace(/\/+$/, '');
  return joined || '/';
}

function dirnameOf(p: string): string {
  const i = p.lastIndexOf('/');
  if (i < 0) return '.';
  return i === 0 ? '/' : p.slice(0, i);
}

/** Confine an import target to the layer root. A relative root ('', '.') means
 * the caller is working in layer-relative space, so any `..` escape or
 * absolute path is refused too. */
function isInsideLayer(target: string, root: string): boolean {
  const relativeRoot = root === '' || root === '.';
  if (relativeRoot) return !isAbsolutePath(target) && !target.startsWith('..');
  return target === root || target.startsWith(`${root}/`);
}

export type ConventionsFileReader = (file: string) => Promise<string | null>;

/** Expand `@file.md` imports depth-first. A missing / escaping / already-seen
 * import is left as the plain line it was (visible, harmless) rather than
 * silently dropped. */
export async function expandImports(
  text: string,
  filePath: string,
  read: ConventionsFileReader,
  opts: { root?: string | null; depth?: number; seen?: Set<string> } = {},
): Promise<{ text: string; imports: ConventionsImport[] }> {
  const imports: ConventionsImport[] = [];
  const depth = opts.depth ?? 0;
  if (depth >= MAX_IMPORT_DEPTH) return { text, imports };
  // Path handling is string-only on purpose: the renderer (GUI) has no
  // node:path, and both surfaces must expand imports identically. Absolute
  // paths behave as before; when callers pass layer-root-relative paths
  // (GUI: filePath 'AGENTS.md' + root ''), targets stay relative and are read
  // through the caller's own reader.
  const abs = cleanPath(normSlashes(filePath));
  const root = opts.root ? cleanPath(normSlashes(opts.root)) : dirnameOf(abs);
  const seen = opts.seen ?? new Set<string>([abs]);
  const out: string[] = [];
  let fence: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    const fenceMark = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMark) {
      if (!fence) fence = fenceMark[1][0];
      else if (fenceMark[1][0] === fence) fence = null;
      out.push(line);
      continue;
    }
    const match = fence ? null : IMPORT_LINE.exec(line.trim());
    if (!match) {
      out.push(line);
      continue;
    }
    const target = cleanPath(joinPath(dirnameOf(abs), normSlashes(match[1])));
    if (!isInsideLayer(target, root) || seen.has(target)) {
      out.push(line);
      continue;
    }
    const body = await read(target);
    if (body === null) {
      out.push(line);
      continue;
    }
    seen.add(target);
    const nested = await expandImports(body.trim(), target, read, {
      root,
      depth: depth + 1,
      seen,
    });
    imports.push({ from: abs, file: target, chars: body.length, depth }, ...nested.imports);
    out.push(nested.text);
  }
  return { text: out.join('\n'), imports };
}

const MENTIONED_PATH = /(?:[\w.@+-]+\/)+[\w.@+-]+\.[A-Za-z0-9]+/g;

/** Repo-relative paths mentioned in a turn's text ("改一下 src/ui/chat.ts").
 * Heuristic by design: a false positive only costs a few tokens of scope, a
 * miss just means the nested file does not load this turn. */
export function mentionedPaths(text: string | null | undefined): string[] {
  if (!text) return [];
  const out = new Set<string>();
  for (const match of text.matchAll(MENTIONED_PATH)) {
    const start = match.index ?? 0;
    // A leading `/`, `:~` or `.` means the token is part of an absolute or
    // parent-relative path (`/etc/hosts.md`, `../x/a.ts`) — not a repo path.
    const before = text.slice(0, start).slice(-1);
    if (before === '/' || before === '\\' || before === ':' || before === '.' || before === '~') continue;
    const rel = normSlashes(match[0]).replace(/^\.\//, '');
    if (!isAbsolutePath(rel) && !rel.startsWith('..')) out.add(rel);
  }
  return [...out];
}

/** Directories between the workspace root and a mentioned path, outermost
 * first, so a nearer `AGENTS.md` overrides a farther one on merge. */
export function ancestorDirsOf(relPath: string): string[] {
  const dirs: string[] = [];
  let dir = dirnameOf(normSlashes(relPath));
  while (dir && dir !== '.' && dir !== '/' && !dir.startsWith('..')) {
    dirs.unshift(dir);
    dir = dirnameOf(dir);
  }
  return dirs;
}

/** Load the `AGENTS.md`/`CLAUDE.md` of every directory a mentioned path lives
 * in, outermost first. Workspace-relative on purpose: the renderer can feed
 * the same directories to an invoke-based reader. */
export async function collectNestedConventions(opts: {
  mentionText: string | null | undefined;
  read: (rel: string) => Promise<string | null>;
}): Promise<{ dir: string; source: string; text: string }[]> {
  const dirs: string[] = [];
  const seenDirs = new Set<string>();
  for (const path of mentionedPaths(opts.mentionText)) {
    for (const dir of ancestorDirsOf(path)) {
      if (seenDirs.has(dir)) continue;
      seenDirs.add(dir);
      dirs.push(dir);
    }
  }
  return loadDirConventions(dirs, opts.read);
}

/** Same load, but triggered by files a turn actually opened rather than by
 * paths guessed from the request text. `seen` (optional, caller-owned) is the
 * per-session record of sources already injected: a directory's rules are
 * worth their tokens once, and the engine re-reads on every batch. */
export async function conventionsForPaths(
  paths: string[],
  read: (rel: string) => Promise<string | null>,
  seen: Set<string> = new Set<string>(),
): Promise<{ dir: string; source: string; text: string }[]> {
  const dirs: string[] = [];
  const seenDirs = new Set<string>();
  for (const path of paths) {
    for (const dir of ancestorDirsOf(path)) {
      if (seenDirs.has(dir)) continue;
      seenDirs.add(dir);
      dirs.push(dir);
    }
  }
  const loaded = await loadDirConventions(dirs, read, seen);
  for (const layer of loaded) seen.add(layer.source);
  return loaded;
}

/** Outermost first, so the nearer file overrides the farther one on merge. */
async function loadDirConventions(
  dirs: string[],
  read: (rel: string) => Promise<string | null>,
  skip: Set<string> = new Set<string>(),
): Promise<{ dir: string; source: string; text: string }[]> {
  const sorted = [...dirs].sort(
    (a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b),
  );
  const out: { dir: string; source: string; text: string }[] = [];
  for (const dir of sorted) {
    // AGENTS.md is the open standard; CLAUDE.md is the fallback for projects
    // written for Claude Code. One source per directory, never both.
    for (const name of ['AGENTS.md', 'CLAUDE.md']) {
      const source = `${dir}/${name}`;
      if (skip.has(source)) break;
      const text = await read(source);
      if (text?.trim()) {
        out.push({ dir, source, text: text.trim() });
        skip.add(source);
        break;
      }
    }
  }
  return out;
}

/** Tools whose arguments name a file the turn actually looked at. Only reading
 * counts: a directory's rules exist to shape work there, and the moment work
 * becomes concrete is when the model opens a file in it. write_file is left
 * out — a brand-new path in a directory says little about whether the turn is
 * working in that part of the repo. */
const FILE_READING_TOOLS = new Set(['read_file', 'edit_file']);

/** Models hand back either a workspace-relative path or an absolute one; the
 * directory chain only makes sense relative to the workspace root. String-only
 * so the renderer can normalize the same way. Paths outside the root are left
 * alone (their ancestor dirs simply won't resolve to a workspace file). */
export function workspaceRelativePath(path: string, root: string | null | undefined): string {
  const p = normSlashes(path).replace(/^\.\//, '');
  if (!root) return p;
  const r = normSlashes(root).replace(/\/+$/, '');
  if (!r) return p;
  if (p === r) return '.';
  return p.startsWith(`${r}/`) ? p.slice(r.length + 1) : p;
}

/** 引擎侧「真读触发下层约定」的候选路径：只留工作区内的相对路径。
 *  workspaceRelativePath 对工作区外的绝对路径原样返回，旧过滤只看 `..`，
 *  于是模型读到宿主目录里的技能/配置文档时，会把 ~/.pure/AGENTS.md 这类
 *  宿主应用自己的开发约定当作项目约定灌进无关会话（判例 session_1798629717766_1）。
 *  与 loadDirConventions 的边界保持同一口径。 */
export function workspaceConventionPaths(
  paths: readonly string[],
  root: string | null | undefined,
): string[] {
  return paths
    .map((path) => workspaceRelativePath(path, root))
    .filter((path) => path && !path.startsWith('..') && !isAbsolutePath(path));
}

/** File paths touched by a batch's read/edit calls (paths kept as given — the
 * caller resolves them against its own workspace root). */
export function filePathsFromToolCalls(
  calls: { function: { name: string; arguments: string } }[],
): string[] {
  const out = new Set<string>();
  for (const call of calls) {
    if (!FILE_READING_TOOLS.has(call.function.name)) continue;
    let args: unknown;
    try {
      args = JSON.parse(call.function.arguments || '{}');
    } catch {
      continue;
    }
    const path = (args as { path?: unknown } | null)?.path;
    if (typeof path === 'string' && path.trim()) out.add(normSlashes(path.trim()));
  }
  return [...out];
}

function layerReport(layer: MergeInput): ConventionsLayerReport {
  const text = stripDefaultMarkers(layer.text).trim();
  return {
    name: layer.name,
    source: layer.source,
    present: text.length > 0,
    sections: text ? splitSections(text).map((s) => s.key || '(前言)') : [],
    chars: text.length,
  };
}

/** Soft-budget warnings for one merged result: a layer over 8k chars or the
 * merged text over 16k. Extracted so the GUI reports the same numbers as
 * `agents:show` and the CLI — the point is the cost per turn, and two surfaces
 * disagreeing about whether a file is "too big" is worse than not warning. */
export function conventionsBudgetWarnings(
  text: string,
  layers: { name: string; present: boolean; chars: number }[],
): string[] {
  const warnings: string[] = [];
  for (const report of layers) {
    if (report.present && report.chars > CONVENTIONS_LAYER_BUDGET) {
      warnings.push(`${report.name} 层 ${report.chars} 字符，超过 ${CONVENTIONS_LAYER_BUDGET} 字符预算`);
    }
  }
  if (text.length > CONVENTIONS_TOTAL_BUDGET) {
    warnings.push(`合并后 ${text.length} 字符，超过 ${CONVENTIONS_TOTAL_BUDGET} 字符预算`);
  }
  return warnings;
}

/** Fold layers parent → child with section-level override, collecting what
 * happened along the way. Exported for tests and for `agents:show`. */
export function mergeLayers(
  layers: MergeInput[],
  extra: { imports?: ConventionsImport[]; paths?: string[] } = {},
): MergedConventions {
  const kept: { key: string; body: string; by: ConventionsLayerName; paths: string[] }[] = [];
  const index = new Map<string, number>();
  const overrides: ConventionsOverride[] = [];
  const appends: ConventionsAppend[] = [];
  const filteredScopes: ConventionsFilteredScope[] = [];
  const filterPaths = extra.paths && extra.paths.length > 0 ? extra.paths : null;
  // The first layer that exists defines the baseline: its sections are not
  // "added by a child", so they stay out of the appends report.
  let seenLayer = false;
  for (const layer of layers) {
    const text = stripDefaultMarkers(layer.text).trim();
    if (!text) continue;
    const isChild = seenLayer;
    seenLayer = true;
    for (const section of splitSections(text)) {
      // Path-scoped section that does not apply to the files in play: drop it.
      // Only callers that actually know the file set pass `paths`.
      if (filterPaths && section.paths.length > 0 && !scopeApplies(section.paths, filterPaths)) {
        const shown = filterPaths.length <= 6 ? filterPaths.join(', ') : `${filterPaths.slice(0, 6).join(', ')} …(+${filterPaths.length - 6})`;
        filteredScopes.push({
          section: section.key || '(前言)',
          by: layer.name,
          paths: section.paths,
          reason: `作用域 [${section.paths.join(' / ')}] 与本次路径 [${shown}] 不匹配`,
        });
        continue;
      }
      const body = section.body;
      const at = index.get(section.key);
      if (at === undefined) {
        if (isChild && section.key) appends.push({ section: section.key, by: layer.name });
        index.set(section.key, kept.length);
        kept.push({ key: section.key, body, by: layer.name, paths: section.paths });
        continue;
      }
      const prev = kept[at];
      const appending = section.mode === 'append';
      overrides.push({
        section: section.key || '(前言)',
        from: prev.by,
        by: layer.name,
        mode: appending ? 'append' : 'override',
        replacedChars: appending ? 0 : prev.body.length,
      });
      kept[at] = {
        key: section.key,
        body: appending ? `${prev.body}\n\n${bodyWithoutHeading(body)}` : body,
        by: layer.name,
        paths: section.paths.length > 0 ? section.paths : prev.paths,
      };
    }
  }
  const renderBody = (s: { body: string; paths: string[] }) => {
    if (s.paths.length === 0) return s.body;
    // Make the scope visible: the model must be able to tell a UI-only rule
    // from a repo-wide one without guessing.
    const [heading, ...rest] = s.body.split('\n');
    const note = `> 生效范围：${s.paths.join(' / ')}`;
    return [heading, '', note, ...rest].join('\n').replace(/\n{3,}/g, '\n\n').trim();
  };
  const text = kept
    .map(renderBody)
    .filter((b) => b.length > 0)
    .join('\n\n');
  const warnings = conventionsBudgetWarnings(text, layers.map(layerReport));
  return {
    text,
    diagnostics: {
      layers: layers.map(layerReport),
      overrides,
      appends,
      imports: extra.imports ?? [],
      scopes: kept.filter((s) => s.paths.length > 0).map((s) => ({ section: s.key || '(前言)', by: s.by, paths: s.paths })),
      filteredScopes,
      ...(filterPaths ? { pathContext: { paths: filterPaths } } : {}),
      warnings,
      mergedChars: text.length,
      mergedSections: kept.length,
    },
  };
}

/** Merge app-level (default) and user-level conventions with override semantics.
 * `null`/empty inputs are tolerated; passing only one layer returns it as-is. */
export function mergeConventions(appText: string | null, userText: string | null): string {
  return mergeLayers([
    { name: 'app', source: 'app', text: appText },
    { name: 'workspace', source: 'workspace', text: userText },
  ]).text;
}

/** Convention filename precedence within one layer: AGENTS.md is the open
 *  standard (60k+ projects); CLAUDE.md is the Claude Code dialect honored as
 *  a fallback so projects from that ecosystem load with zero migration.
 *  Same layer never reads both — AGENTS.md wins, no double-source conflicts.
 *  Seeding always targets AGENTS.md (the canonical name) regardless. */
const CONVENTION_FILENAMES = ['AGENTS.md', 'CLAUDE.md'] as const;

/** Node-only: read the first convention file that exists in `root`, and say
 *  which name won. Returns null when the layer is missing. */
async function readLayerFile(
  root: string | null | undefined,
): Promise<{ text: string; file: string; path: string } | null> {
  if (!root) return null;
  try {
    const fs = await import('node:fs');
    const path = await import('node:path');
    for (const name of CONVENTION_FILENAMES) {
      const p = path.join(root, name);
      if (fs.existsSync(p)) return { text: fs.readFileSync(p, 'utf8').trim(), file: name, path: p };
    }
  } catch {
    /* ignore an unreadable layer */
  }
  return null;
}

async function readAgentsMdNode(root: string | null | undefined): Promise<string | null> {
  return (await readLayerFile(root))?.text ?? null;
}

/** Node-only: read <root>/AGENTS.md (exported for callers that seed the
 * global user layer from the app default). Returns null when missing. */
export const readAgentsMdAt = readAgentsMdNode;

/** Node-only: ensure <root>/AGENTS.md exists, seeding it from `content` when
 * missing. Best-effort; never overwrites an existing user file. */
export async function ensureAgentsMdAt(
  root: string | null | undefined,
  content?: string | null,
): Promise<void> {
  if (!root) return;
  if (!content || !content.trim()) return;
  try {
    const fs = await import('node:fs');
    const path = await import('node:path');
    if (!fs.existsSync(root)) fs.mkdirSync(root, { recursive: true });
    const p = path.join(root, 'AGENTS.md');
    if (!fs.existsSync(p)) fs.writeFileSync(p, content.trim() + '\n', 'utf8');
  } catch {
    /* ignore — seeding is best-effort */
  }
}

/** Node-only: load + merge the app, global-user, and workspace layers from
 * disk, together with the merge report (layer sources, overridden sections,
 * sections a child layer added). Browser/renderer callers should read the
 * files via their own mechanism and pass the merged text directly.
 * Merge precedence (override + inherit): workspace > global-user
 * (`~/.pure`) > app. */
export async function loadMergedConventionsWithDiagnostics(
  roots: ConventionsRoots = {},
): Promise<MergedConventions> {
  const appFolder = roots.appSpaceRoot ?? null;
  const appFile = appFolder ? await readLayerFile(appFolder) : null;
  const appText =
    roots.appText !== undefined
      ? roots.appText
      : appFile
        ? appFile.text
        : DEFAULT_AGENTS_MD;
  const appSource = appFile && roots.appText === undefined
    ? appFile.path
    : '内置默认 (templates/default-agents.md)';
  const globalFile = await readLayerFile(roots.globalUserRoot);
  const userFile = await readLayerFile(roots.userSpaceRoot);

  // `@file.md` imports are expanded per layer, confined to that layer's root.
  const readDisk: ConventionsFileReader = async (file) => {
    try {
      const fs = await import('node:fs');
      return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() : null;
    } catch {
      return null;
    }
  };
  const imports: ConventionsImport[] = [];
  // Nested layers (monorepo): directories named in this turn's text pull in
  // their own AGENTS.md, nearest last so it overrides farther rules.
  const nested: { source: string; text: string }[] = [];
  if (roots.nestedFrom && roots.userSpaceRoot) {
    try {
      const path = await import('node:path');
      const nestedFiles = await collectNestedConventions({
        mentionText: roots.nestedFrom,
        read: (rel) => readDisk(path.resolve(roots.userSpaceRoot as string, rel)),
      });
      for (const file of nestedFiles) {
        const expanded = await expandImports(
          file.text,
          path.resolve(roots.userSpaceRoot, file.source),
          readDisk,
          { root: roots.userSpaceRoot },
        );
        imports.push(...expanded.imports);
        nested.push({ source: file.source, text: expanded.text });
      }
    } catch {
      /* nested discovery is best-effort */
    }
  }
  const expand = async (file: { text: string; path: string } | null, root: string | null | undefined) => {
    if (!file) return null;
    const expanded = await expandImports(file.text, file.path, readDisk, { root });
    imports.push(...expanded.imports);
    return expanded.text;
  };
  const appExpanded = await expand(appFile, appFolder);
  const globalText = (await expand(globalFile, roots.globalUserRoot)) ?? null;
  const userText = (await expand(userFile, roots.userSpaceRoot)) ?? null;

  return mergeLayers([
    { name: 'app', source: appSource, text: appExpanded ?? appText },
    {
      name: 'global',
      source: roots.globalUserRoot
        ? `${roots.globalUserRoot}${globalFile ? `/${globalFile.file}` : ' (缺失)'}`
        : '(未配置)',
      text: globalText,
    },
    {
      name: 'workspace',
      source: roots.userSpaceRoot
        ? `${roots.userSpaceRoot}${userFile ? `/${userFile.file}` : ' (缺失)'}`
        : '(未配置)',
      text: userText,
    },
    ...nested.map((file) => ({ name: 'nested' as const, source: file.source, text: file.text })),
  ], { imports });
}

/** Node-only: merged conventions text only (no report). */
export async function loadMergedConventions(roots: ConventionsRoots = {}): Promise<string> {
  return (await loadMergedConventionsWithDiagnostics(roots)).text;
}

/** What was last written into the user's global file, per section. Lets an
 * upgrade tell "this section is still our text" from "the user rewrote it". */
export interface SeedState {
  version: number;
  sections: Record<string, string>;
}

export interface SeedUpgradeResult {
  text: string;
  version: number;
  /** Sections replaced by the newer default (user had not touched them). */
  adopted: string[];
  /** Sections the user file did not have (safe, purely additive). */
  added: string[];
  /** Sections left exactly as the user wrote them. */
  kept: string[];
  state: SeedState;
}

export function parseSeedState(raw: string | null | undefined): SeedState | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<SeedState>;
    if (!parsed || typeof parsed !== 'object') return null;
    const sections: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed.sections ?? {})) {
      if (typeof v === 'string') sections[k] = v;
    }
    return { version: Number(parsed.version) || 0, sections };
  } catch {
    return null;
  }
}

/** Move an existing seeded global file toward a newer product default without
 * ever clobbering user edits: sections the user rewrote are left alone,
 * sections still byte-identical to what we last seeded are updated, and
 * sections the file is missing are appended. Pure — no I/O. */
export function upgradeSeededAgentsMd(
  userText: string,
  defaultsText: string,
  state: SeedState | null,
): SeedUpgradeResult {
  const defaults = splitSections(stripDefaultMarkers(defaultsText));
  const version = defaultVersionOf(defaultsText);
  const userSections = splitSections(userText).filter((s) => s.body.length > 0);
  const byKey = new Map(userSections.map((s, i) => [s.key, i]));
  const nextState: SeedState = { version, sections: {} };
  const adopted: string[] = [];
  const added: string[] = [];
  const kept: string[] = [];
  const bodies = userSections.map((s) => s.body);

  for (const def of defaults) {
    const label = def.key || '(前言)';
    const at = byKey.get(def.key);
    if (at === undefined) {
      // Missing in the user file: appending is safe either way.
      if (def.body.trim()) {
        bodies.push(def.body.trim());
        byKey.set(def.key, bodies.length - 1);
        added.push(label);
        nextState.sections[def.key] = def.body.trim();
      }
      continue;
    }
    const current = bodies[at];
    const untouched = state ? state.sections[def.key] === current : false;
    if (untouched) {
      bodies[at] = def.body.trim();
      adopted.push(label);
      nextState.sections[def.key] = def.body.trim();
    } else {
      kept.push(label);
      // Baseline becomes what the user actually has: from now on an upgrade
      // only fires when the user leaves that text alone.
      nextState.sections[def.key] = current;
    }
  }
  // Sections the user added that the default does not define: keep their
  // baseline entries so a later default can note them as user-owned.
  for (const [key, body] of Object.entries(state?.sections ?? {})) {
    if (!(key in nextState.sections)) nextState.sections[key] = body;
  }

  return {
    text: bodies.filter((b) => b.length > 0).join('\n\n'),
    version,
    adopted,
    added,
    kept,
    state: nextState,
  };
}

/** Node-only: seed or upgrade <root>/AGENTS.md from the product default,
 * keeping `<root>/AGENTS.default.json` as the "what we last wrote" baseline.
 * Returns a one-line summary when anything changed, null otherwise. */
export async function syncSeededAgentsMd(
  root: string | null | undefined,
  defaultsText: string | null | undefined,
): Promise<string | null> {
  if (!root || !defaultsText?.trim()) return null;
  try {
    const fs = await import('node:fs');
    const path = await import('node:path');
    if (!fs.existsSync(root)) fs.mkdirSync(root, { recursive: true });
    const mdPath = path.join(root, 'AGENTS.md');
    const statePath = path.join(root, 'AGENTS.default.json');
    const rawState = fs.existsSync(statePath) ? fs.readFileSync(statePath, 'utf8') : null;
    const state = parseSeedState(rawState);
    const current = fs.existsSync(mdPath) ? fs.readFileSync(mdPath, 'utf8') : null;

    if (current === null) {
      const seeded = stripDefaultMarkers(defaultsText).trim();
      const seededState: SeedState = {
        version: defaultVersionOf(defaultsText),
        sections: Object.fromEntries(splitSections(seeded).map((s) => [s.key, s.body.trim()])),
      };
      fs.writeFileSync(mdPath, `${seeded}\n`, 'utf8');
      fs.writeFileSync(statePath, `${JSON.stringify(seededState, null, 2)}\n`, 'utf8');
      return '已写入默认约定 (~/.pure/AGENTS.md)';
    }

    const result = upgradeSeededAgentsMd(current, defaultsText, state);
    const nextStateJson = `${JSON.stringify(result.state, null, 2)}\n`;
    let changed = false;
    if (result.text.trim() !== current.trim()) {
      fs.writeFileSync(mdPath, `${result.text.trim()}\n`, 'utf8');
      changed = true;
    }
    if (rawState !== nextStateJson) {
      fs.writeFileSync(statePath, nextStateJson, 'utf8');
      changed = true;
    }
    if (!changed) return null;
    const parts = [
      result.added.length ? `新增 ${result.added.length} 节` : '',
      result.adopted.length ? `采纳新版 ${result.adopted.length} 节` : '',
      result.kept.length ? `保留你的改动 ${result.kept.length} 节` : '',
    ].filter(Boolean);
    return `默认约定已更新到 v${result.version}：${parts.join('，') || '无变化'}`;
  } catch {
    return null;
  }
}

/** Human-readable merge report for `bun run agents:show` / in-session debug. */
export function formatConventionsDiagnostics(d: ConventionsDiagnostics): string {
  const layerName: Record<ConventionsLayerName, string> = {
    app: 'app',
    global: 'global',
    workspace: 'workspace',
    nested: 'nested',
  };
  const lines: string[] = [
    `AGENTS.md 合并结果：${d.mergedSections} 节 / ${d.mergedChars} 字符`,
  ];
  for (const l of d.layers) {
    const count = l.present ? `${l.sections.length} 节 / ${l.chars} 字符` : '缺失';
    lines.push(`  ${layerName[l.name].padEnd(9)} ${l.source}  —  ${count}`);
  }
  if (d.overrides.length === 0) {
    lines.push('  覆盖：无');
  } else {
    lines.push('  覆盖（子层替换父层同名节）：');
    for (const o of d.overrides) {
      const effect = o.mode === 'append' ? '追加' : `-${o.replacedChars} 字符`;
      lines.push(`    「${o.section}」  ${o.from} → ${o.by}  （${effect}）`);
    }
  }
  if (d.appends.length > 0) {
    lines.push('  新增（仅子层定义）：');
    for (const a of d.appends) lines.push(`    「${a.section}」  by ${a.by}`);
  }
  if (d.pathContext?.paths?.length) {
    const ctx = d.pathContext.paths.length <= 6
      ? d.pathContext.paths.join(', ')
      : `${d.pathContext.paths.slice(0, 6).join(', ')} …(+${d.pathContext.paths.length - 6})`;
    lines.push(`  作用域判定（本次路径：${ctx}）：`);
    if (d.scopes.length === 0) {
      lines.push('    命中：无');
    } else {
      lines.push('    命中（已生效）：');
      for (const s of d.scopes) lines.push(`      「${s.section}」  ${s.paths.join(' / ')}  by ${s.by}`);
    }
    if (!d.filteredScopes || d.filteredScopes.length === 0) {
      lines.push('    未命中（已过滤）：无');
    } else {
      lines.push('    未命中（已过滤）：');
      for (const s of d.filteredScopes) lines.push(`      「${s.section}」  ${s.paths.join(' / ')}  by ${s.by}  —  ${s.reason}`);
    }
  } else if (d.scopes.length > 0) {
    lines.push('  作用域（已声明；本次未按路径过滤，默认保留）：');
    for (const s of d.scopes) lines.push(`    「${s.section}」  ${s.paths.join(' / ')}  by ${s.by}`);
  }
  if (!d.pathContext?.paths?.length && d.filteredScopes && d.filteredScopes.length > 0) {
    lines.push('  作用域未命中（已过滤）：');
    for (const s of d.filteredScopes) lines.push(`    「${s.section}」  ${s.paths.join(' / ')}  by ${s.by}  —  ${s.reason}`);
  }
  if (d.warnings.length > 0) {
    lines.push('  预算警告：');
    for (const w of d.warnings) lines.push(`    ${w}`);
  }
  if (d.imports.length > 0) {
    lines.push('  导入（@file.md 展开）：');
    for (const i of d.imports) {
      lines.push(`    ${i.from} → ${i.file}  （${i.chars} 字符，depth ${i.depth}）`);
    }
  }
  return lines.join('\n');
}
