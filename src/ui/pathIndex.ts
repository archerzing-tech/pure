// src/ui/pathIndex.ts
// Roadmap 阶段 11.2 (P1) — workspace path repair for the GUI composer.
// A slipped character in a path ("src/ui/mian.ts") used to send the agent
// hunting for a file that does not exist; models do not stop and ask, they pick
// the closest-looking file and edit it. This module can rewrite such a token
// into a path that really exists in the workspace — and nothing else.
// Two halves, deliberately split so the composer never pays for the I/O:
//   warmPathIndex()          async (glob IPC + recent writes), fire-and-forget;
//                            the send path only ever reads a warm index
//   correctWorkspacePaths()  pure + synchronous, unit-tested without a harness
// Iron laws (roadmap 阶段 11): only a UNIQUE candidate within a small edit
// distance is applied — two candidates mean we cannot know which file the user
// meant, so the draft goes out untouched. Absolute paths, URLs, globs, fenced
// code and bare filenames are never touched either: this repairs a path the
// user typed, it does not guess which file they meant.
// 阶段 11.3 (P2) reuses the same matcher for the OTHER half of that refusal:
// when two or more candidates are within range, the composer shows them as a
// hint (findAmbiguousPaths) instead of rewriting. Still no guessing, still the
// user's own words in the draft.

import { isTauriRuntime, loadTauriCore } from '../shared/tauri';
import { buildContextCandidates } from './inlineAutocomplete';

export interface PathRepair {
  from: string;
  to: string;
}

export interface PathCorrection {
  /** Text to send. Identical to the input when nothing was corrected. */
  text: string;
  /** What changed — feeds the transcript note and "use my original words". */
  repairs: PathRepair[];
}

/** 阶段 11.3 — a typed path token that two or more existing files fit equally
 *  well. We cannot know which one the user meant, so nothing is rewritten: the
 *  composer shows the candidates and the model is asked to clarify. */
export interface AmbiguityHint {
  /** The token exactly as it appears in the draft (no trailing punctuation). */
  token: string;
  /** Workspace paths within the edit-distance limit, closest first. */
  candidates: string[];
}

// ── Index (async side) ──

const INDEX_TTL_MS = 60_000;
const MAX_INDEX_FILES = 1200;

/** Extensions worth indexing: the files a coding request actually names. */
const INDEXED_EXTENSIONS = '{ts,tsx,js,jsx,mjs,cjs,md,mdx,json,css,html,py,rs,go,java,rb,php,toml,yaml,yml,sh,sql,vue,svelte}';

/** Directory names that are never the file the user meant, and would crowd the
 *  index out — the glob IPC truncates at a cap BEFORE we get to filter. */
const NOISE_DIRS = [
  'node_modules/', '.git/', 'dist/', 'build/', 'out/', 'target/', 'vendor/',
  '.next/', '__pycache__/', '.venv/', 'venv/', 'coverage/', '.cache/',
];

let index: readonly string[] = [];
let indexWorkspace = '';
let warmedAt = 0;
let warmingWorkspace = '';
let warming: Promise<void> | null = null;

/** Warm index as a plain list — the composer reads it synchronously. */
export function getPathIndex(): readonly string[] {
  return index;
}

/** Test seam: nothing in the app needs to drop a warm index. */
export function resetPathIndex(): void {
  index = [];
  indexWorkspace = '';
  warmedAt = 0;
  warmingWorkspace = '';
  warming = null;
}

/**
 * Build/refresh the index for a workspace in the background.
 *
 * Callers never await this on the send path: a cold index simply means "no
 * correction this turn", which is the honest failure mode (an unawaited local
 * glob must never delay the user's send, and it must never be required for
 * correctness).
 */
export interface WarmPathIndexOptions {
  force?: boolean;
  /** 测试缝：替换真实的 glob/IPC 构建，用来验证工作区往返切换时的发布顺序。 */
  build?: (workspace: string) => Promise<string[]>;
}

export function warmPathIndex(workspace: string, options: WarmPathIndexOptions = {}): Promise<void> {
  if (!workspace) {
    index = [];
    indexWorkspace = '';
    // 清空后，上一工作区仍在飞的构建不得再发布旧索引（warmingWorkspace 变了，
    // then 里的守卫才会拦住它）。
    warmingWorkspace = '';
    warming = null;
    return Promise.resolve();
  }
  if (indexWorkspace === workspace && !options.force && Date.now() - warmedAt < INDEX_TTL_MS) {
    return Promise.resolve();
  }
  // force 要真的重建：同工作区已有 in-flight 时返回旧 promise 会让强制刷新
  // 变成空操作；旧构建晚到由下面的 warming !== promise 守卫拦住。
  if (!options.force && warming && warmingWorkspace === workspace) return warming;
  warmingWorkspace = workspace;
  let promise: Promise<void>;
  const build = options.build ?? buildIndex;
  promise = build(workspace)
    .then((paths) => {
      // 只发布当前在飞的这一次构建：A→B→A 往返时旧 A 构建晚到，工作区名
      // 又是 A，仅比字符串会把旧索引盖到新构建上。resetPathIndex() 也会
      // 把 warming 置空，这里一并拦住。
      if (warming !== promise) return;
      index = paths;
      indexWorkspace = workspace;
      warmedAt = Date.now();
    })
    .catch(() => {
      // No index is a working state (correction off); never surface I/O noise
      // into the composer.
    })
    .finally(() => {
      // 只清自己：切工作区后旧构建的 finally 不能把新构建的 in-flight 标记抹掉。
      if (warming === promise) warming = null;
    });
  warming = promise;
  return warming;
}

async function buildIndex(workspace: string): Promise<string[]> {
  const paths = new Set<string>();
  // Recently written files first: they are exactly what the user is most likely
  // to name next, and they cost no IPC.
  for (const candidate of await recentWrittenPaths()) paths.add(candidate);
  for (const path of await globWorkspaceFiles(workspace)) paths.add(path);
  return [...paths].sort();
}

async function recentWrittenPaths(): Promise<string[]> {
  const candidates = await buildContextCandidates();
  return candidates.filter((candidate) => candidate.kind === 'path').map((candidate) => candidate.insert);
}

async function globWorkspaceFiles(workspace: string): Promise<string[]> {
  if (!isTauriRuntime()) return [];
  const core = await loadTauriCore();
  if (!core) return [];
  const raw = await core.invoke<string>('glob_files', {
    workspace,
    pattern: `**/*${INDEXED_EXTENSIONS}`,
    path: null,
    maxResults: MAX_INDEX_FILES,
  });
  const text = String(raw ?? '');
  if (!text || text.startsWith('No files matching')) return [];
  return text
    .split('\n')
    .map((line) => line.trim().replace(/\\/g, '/'))
    .filter((line) => line && !NOISE_DIRS.some((dir) => line.includes(dir)));
}

// ── Matcher (pure side) ──

/** Path-ish runs of text. CJK is included: this project (and many of its
 *  users') files carry Chinese names, e.g. 改进进度记录.md.
 *
 *  `:` and `\` are in the class so a Windows path survives as ONE token. Without
 *  them `D:\work\src\ui\mian.ts` split into `D`, `work`, …, `mian.ts`, and that
 *  bare `mian.ts` could be "repaired" into a workspace file — rewriting an
 *  absolute path this module promises never to touch (it also split `https://`
 *  into two tokens). */
const TOKEN_RE = /[\w./@:\\\u4e00-\u9fff-]+/g;

/** Fenced code is quoted material, not an instruction. Rewriting a path inside
 *  it would edit the snippet the user is asking about. */
const FENCE_RE = /```[\s\S]*?```/g;

/** Sentence punctuation that HAPPENS to be in the token character class. */
const TRAILING_PUNCT = /[.:]+$/;

/** `path:line` / `path:line:col` — only the path half is repairable; the suffix
 *  is the user's own precision and must survive the rewrite. Splitting it also
 *  keeps a bare `src/ui/main.ts` exact-match check working on such tokens (the
 *  tokenizer keeps `:` inside a token so Windows drive letters stay whole). */
function splitLineSuffix(token: string): { path: string; suffix: string } {
  const match = /^(.*?)(:\d+(?::\d+)?)$/.exec(token);
  return match ? { path: match[1], suffix: match[2] } : { path: token, suffix: '' };
}

/**
 * "Create a new file at this path" intent. A path the user is about to CREATE
 * does not exist by definition, and the nearest existing path is by definition
 * NOT what they meant — rewriting "新建 src/ui/main2.ts" into the existing
 * main.ts would silently redirect a brand-new file onto an existing one. This
 * is the one case where a near match must be ignored rather than trusted.
 */
const CREATION_INTENT_RE = /(?:新建|创建|新增|另建|另建一个|建一个|新的?文件|create\s+(?:a\s+)?new|new\s+file|add\s+a\s+new\s+file)/i;

/** The clause a token sits in: the note has to judge intent from the sentence,
 *  not from the whole draft ("新建一个文件，另外改一下 src/ui/mian.ts" — the
 *  first half must not shield the second). */
function enclosingClause(text: string, start: number): string {
  const before = text.slice(Math.max(0, start - 60), start);
  const after = text.slice(start, start + 60);
  const cutter = /[。！？；\n，,]/;
  const head = before.split(cutter).pop() ?? '';
  const tail = after.split(cutter)[0] ?? '';
  return `${head}${tail}`;
}

function looksLikePath(token: string): boolean {
  if (token.length < 3 || token.length > 200) return false;
  // Absolute paths, URLs, globs and package scopes are out of scope: we cannot
  // tell a typo from a path that lives outside the workspace.
  if (token.includes('://') || token.startsWith('/') || token.startsWith('~') || token.startsWith('@')) return false;
  // Windows forms the POSIX checks above cannot see:
  //   • a drive-letter path (`D:\src\main.ts`, `C:/src/main.ts`) — absolute,
  //     exactly like `/etc/hosts.ts` on POSIX;
  //   • a UNC share (`\\host\share\x.ts`) — absolute without a colon.
  // (`path:line` never reaches here: splitLineSuffix() strips the suffix first,
  // so the remaining path still gets repaired.)
  if (token.includes(':') || token.startsWith('\\\\')) return false;
  if (/[*?[\]{}<>|"']/.test(token)) return false;
  if (/\.[A-Za-z0-9]{1,8}$/.test(token)) return true;
  return token.includes('/') && /[A-Za-z0-9\u4e00-\u9fff]/.test(token);
}

/** How many characters may differ: tight enough that a real filename the user
 *  typed is never rewritten into a neighbour. */
function distanceLimit(token: string): number {
  if (token.length <= 6) return 1;
  if (token.length <= 14) return 2;
  return 3;
}

/** Levenshtein with an early exit once a whole row exceeds `limit`. */
function boundedDistance(a: string, b: string, limit: number): number {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > limit) return limit + 1;
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const value = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + cost);
      current.push(value);
      if (value < rowMin) rowMin = value;
    }
    if (rowMin > limit) return limit + 1;
    previous = current;
  }
  return previous[b.length];
}

/** Every workspace path within the edit-distance limit of `token`, closest
 *  first. This is the shared primitive: correction takes it only when it holds
 *  exactly one path (a unique reading), the ambiguity hint takes it when it
 *  holds two or more. Linear over the (bounded) index, so the composer can call
 *  it on every keystroke. */
function nearPathCandidates(token: string, paths: readonly string[]): string[] {
  const limit = distanceLimit(token);
  const lower = token.toLowerCase();
  const found: Array<{ path: string; distance: number }> = [];
  for (const candidate of paths) {
    const distance = boundedDistance(lower, candidate.toLowerCase(), limit);
    if (distance > limit) continue;
    found.push({ path: candidate, distance });
  }
  // Stable by distance: ties keep index order, which is what the hint list
  // shows (closest first). Array.prototype.sort is stable in every runtime we
  // target (V8 / JSC / WebKit).
  found.sort((a, b) => a.distance - b.distance);
  return found.map((entry) => entry.path);
}

/** The single closest index path — and ONLY when it is the single one close
 *  enough to be certain. Nothing close and two-or-more close (a tie, or several
 *  plausible files) both mean "we cannot know", so both return null: correction
 *  stays off and 11.3 offers the candidates as a hint instead. */
function nearestPath(token: string, paths: readonly string[]): string | null {
  const candidates = nearPathCandidates(token, paths);
  return candidates.length === 1 ? candidates[0] : null;
}

function insideSpan(index: number, spans: Array<[number, number]>): boolean {
  return spans.some(([start, end]) => index >= start && index < end);
}

/**
 * Rewrite path tokens that are one slip away from a path that exists.
 *
 * Returns the text to send plus what changed; with no confident match the input
 * is returned untouched. Repeated occurrences are all corrected, and each
 * distinct slip is reported once (the note reads as a list of corrections, not
 * as a list of positions).
 */
export function correctWorkspacePaths(text: string, paths: readonly string[]): PathCorrection {
  if (!text || paths.length === 0) return { text, repairs: [] };
  const exact = new Set(paths);
  const fences: Array<[number, number]> = [...text.matchAll(FENCE_RE)]
    .map((match) => [match.index ?? 0, (match.index ?? 0) + match[0].length] as [number, number]);
  const memo = new Map<string, string | null>();
  const edits: Array<{ start: number; end: number; from: string; to: string }> = [];
  for (const match of text.matchAll(TOKEN_RE)) {
    const start = match.index ?? 0;
    const token = match[0].replace(TRAILING_PUNCT, '');
    if (!token || insideSpan(start, fences)) continue;
    // Repair the path half only: `end` stops before any `:line` suffix, so the
    // suffix is left exactly as the user wrote it.
    const tokenPath = splitLineSuffix(token).path;
    if (exact.has(tokenPath)) continue;
    if (!looksLikePath(tokenPath)) continue;
    if (CREATION_INTENT_RE.test(enclosingClause(text, start))) continue;
    if (!memo.has(tokenPath)) memo.set(tokenPath, nearestPath(tokenPath, paths));
    const target = memo.get(tokenPath);
    if (!target) continue;
    edits.push({ start, end: start + tokenPath.length, from: tokenPath, to: target });
  }
  if (edits.length === 0) return { text, repairs: [] };
  let out = text;
  for (const edit of [...edits].sort((a, b) => b.start - a.start)) {
    out = out.slice(0, edit.start) + edit.to + out.slice(edit.end);
  }
  const repairs: PathRepair[] = [];
  const seen = new Set<string>();
  for (const edit of edits) {
    if (seen.has(edit.from)) continue;
    seen.add(edit.from);
    repairs.push({ from: edit.from, to: edit.to });
  }
  return { text: out, repairs };
}

/**
 * 阶段 11.3 — find path tokens we deliberately refused to rewrite because two or
 * more existing files fit. Same gate as correctWorkspacePaths (token not an
 * exact path ∧ path-shaped ∧ not a creation intent ∧ outside fenced code), with
 * the one difference that is the whole point of this pass: it fires exactly when
 * correction declines for lack of a unique reading.
 *
 * Read-only: the caller shows the candidates and never edits the draft. Each
 * distinct token is reported once, in first-appearance order.
 */
export function findAmbiguousPaths(text: string, paths: readonly string[]): AmbiguityHint[] {
  if (!text || paths.length === 0) return [];
  const exact = new Set(paths);
  const fences: Array<[number, number]> = [...text.matchAll(FENCE_RE)]
    .map((match) => [match.index ?? 0, (match.index ?? 0) + match[0].length] as [number, number]);
  const memo = new Map<string, string[]>();
  const hints: AmbiguityHint[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(TOKEN_RE)) {
    const start = match.index ?? 0;
    const token = match[0].replace(TRAILING_PUNCT, '');
    if (!token || insideSpan(start, fences)) continue;
    const tokenPath = splitLineSuffix(token).path;
    if (exact.has(tokenPath)) continue;
    if (!looksLikePath(tokenPath)) continue;
    if (CREATION_INTENT_RE.test(enclosingClause(text, start))) continue;
    if (seen.has(tokenPath)) continue;
    if (!memo.has(tokenPath)) memo.set(tokenPath, nearPathCandidates(tokenPath, paths));
    const candidates = memo.get(tokenPath) ?? [];
    if (candidates.length < 2) continue;
    seen.add(tokenPath);
    hints.push({ token: tokenPath, candidates });
  }
  return hints;
}
