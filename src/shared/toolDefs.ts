// src/shared/toolDefs.ts
// Canonical LLM-facing tool schemas + metadata for the built-in tools — the
// single source of truth shared by every runtime so the schemas the model sees
// never drift from what actually executes:
//   - CLI: NodeToolAdapter.getTools() (cli.ts advertises these directly)
//   - CLI/GUI permission layer: ToolRegistry derives BUILT_IN_TOOLS from these
//     (tags / riskLevel are permission-layer concerns, kept in ToolRegistry)
//   - GUI: TauriToolAdapter.TOOL_DEFINITIONS (getWebToolDefs/getSysInfoToolDefs)
// Descriptions are intentionally platform-neutral (e.g. web_search names no
// concrete backend order — Node and Rust probe different sets).

import { hostEnv } from './hostEnv';
import type { ToolDefinition } from './types';
import type { DesktopAppToolName } from './desktopAppToolkit';

/** 支级合并工具名：父模型显式请求才把支账落进会话树，子代理永远不能自合。 */
export const MERGE_BRANCH_TOOL_NAME = 'merge_branch';

// No widening annotation on purpose: the `as const` keeps every `name` a
// literal, so the Record<BuiltinToolName, …> tables in ToolRegistry (TOOL_TAGS)
// and below (TOOL_METADATA_TABLE) FAIL TO COMPILE when a def lacks its entry —
// that is the compiler-enforced trio this module promises. Annotating the
// const with `readonly ToolDefinition[]` silently erased the literals and
// vacated both guards (found by 3.1's negative check: a missing tag entry
// typechecked fine).
export const BUILT_IN_TOOL_DEFS = [
  {
    name: 'read_file',
    description: 'Read a file from the workspace: text/code (UTF-8/UTF-16/GBK/GB18030), PDF (Chinese-capable), DOCX/XLSX/PPTX/ODT, RTF; images (png/jpg/gif/webp/bmp, up to 5MB) return a visible image attachment; binary/scanned files return an actionable error. Never paste a whole file into the conversation — read the relevant range and reference the path. Lines carry a `N→` line-number display prefix (never copy it into edit_file oldString/newString). Optionally pass startLine/endLine; very large files and ranges over ~32k characters return the head plus a continue footer, and lines over 2000 chars are clipped — request narrower ranges instead of re-reading wide ones. Pointing path at a directory lists its first-level contents with exact paths. Pass outline:true for a SYMBOL OUTLINE (one line per declaration with its line number; covers the whole file and ignores startLine/endLine) — the cheap way to inspect a large source file before choosing a range. The returned content is authoritative: do not re-open the same file with shell wc/grep/tail; request another range or an outline instead.',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path — relative paths resolve from the workspace root; absolute paths anywhere on disk work too (e.g. C:/tmp/a.docx, ~/Documents/notes.txt).' },
        startLine: { type: 'number', description: 'First line to read (1-indexed, optional)' },
        endLine: { type: 'number', description: 'Last line to read (1-indexed, optional)' },
        outline: { type: 'boolean', description: 'Return a symbol outline (declarations + line numbers) instead of the body; ignores startLine/endLine.' },
        lineNumbers: { type: 'boolean', description: 'Prefix each body line with `N→` (default true); turn off only for byte-exact content.' },
      },
      required: ['path'],
    },
  },
  {
    name: 'write_file',
    description: 'Create or overwrite a file in the workspace. Parent directories are created automatically. Overwriting an EXISTING file that you have not read in this session is refused: read it first (then edit_file for a targeted change) or pass overwrite:true. With append:true the content is appended instead (missing file is created) — a file too large for one call is written as a first chunk, then append:true calls. Size discipline: the only reason to split is the single-call output ceiling (~24,000 characters), not size preference — the default is one write per file, and past the ceiling you continue with append:true calls back to back. Cutting a 12k-character file into 5k pieces buys nothing and costs a full model round per piece. Prefer structure instead: independent modules are separate files issued as ONE parallel batch of write_file calls; a module whose whole-file generation would still flood this conversation belongs in a delegated worker session instead. Never emit a big artifact as one giant code block in chat — split it by concern (index.html + styles.css + app.js). Once the file exists, change it with edit_file and the delta, never by re-sending the body. A revise request on an existing document ("simplify this doc", "trim section 3", "把这段改短") is a set of DELETIONS and replacements — remove each affected section with edit_file and keep untouched text byte-identical, so a reader can see exactly what changed; re-emit the whole document only when the restructure genuinely rewrites most sections. A call that runs past the ceiling is the shape most likely to be truncated mid-body.',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path — relative paths resolve from the workspace root; absolute paths anywhere on disk work too. The workspace is only the default base for relative paths, not a confinement boundary.' },
        content: { type: 'string', description: 'Content to write to the file' },
        append: { type: 'boolean', description: 'Append to the file instead of overwriting (created if missing). For files too large for one call: write part 1 normally, then append part 2, part 3, …' },
        overwrite: { type: 'boolean', description: 'Replace an existing file even though it was not read in this session. Use only when a full intentional rewrite is the goal.' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'edit_file',
    description: 'Replace an exact string in a file. Read the file first; if the target is not found, re-read and use shorter exact context instead of repeating the edit. Line endings are handled safely; fuzzy replacement is never used. A `N→` prefix copied from read_file is stripped when the whole block carries it. The result echoes a numbered window around the change — confirm placement from it instead of re-reading. For changes to a large file this beats write_file — emit the delta, not the whole file. Batch independent edits (several files or non-overlapping regions) as one edit_file call per spot in the SAME assistant message; overlapping edits to the same text go in sequence.',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File path — relative paths resolve from the workspace root; absolute paths anywhere on disk work too. The workspace is only the default base for relative paths, not a confinement boundary.' },
        oldString: { type: 'string', description: 'Exact string to find and replace' },
        newString: { type: 'string', description: 'Replacement string' },
        allowMultiple: { type: 'boolean', description: 'If true, replace all occurrences. Default: false' },
      },
      required: ['path', 'oldString', 'newString'],
    },
  },
  {
    // 检索面収口后不再对模型可见（2026-11-22）：code_searcher 是代码检索的唯一
    // 入口，find_files 管文档主题定位。这个定义只为执行面兼容而留在注册表里，
    // 既不进常驻清单也不进 discover 候选（HIDDEN_TOOL_NAMES）。
    name: 'search_files',
    description: 'Search for a text pattern inside files under the workspace (content search, not filename matching). Searches inside supported documents too: PDF, DOCX, XLSX, PPTX, ODT, RTF, and GBK-encoded text. Returns matching lines with file paths and line numbers; unreadable binary files are listed in a skip notice instead of being silently ignored.',
    input_schema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Text to search for (literal substring)' },
        path: { type: 'string', description: 'Directory to search in (relative to workspace), or a single file to search directly. Default: workspace root' },
        filePattern: { type: 'string', description: 'Glob to filter files. e.g. "*.ts", "*.{ts,js}", "*.pdf"' },
        maxResults: { type: 'number', description: 'Max results to return. Default: 50, max 500' },
        caseSensitive: { type: 'boolean', description: 'Match case exactly. Default: false' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'find_files',
    description: 'Locate files by topic when you do not know which file holds it — documents, dumps, notes, non-code material (e.g. "学历", "发票"). Filename matches rank first, then content hits; top candidates return snippet lines. Works inside PDF/DOCX/XLSX/PPTX/ODT/RTF and GBK text. NOT for code or symbol lookup: use code_searcher. Dependency dirs (node_modules, venv, target, …) are skipped unless named explicitly.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Topic or keyword to find; fewer distinctive words work better than a long phrase.' },
        path: { type: 'string', description: 'Directory or single file to search (relative to workspace; default root)' },
        filePattern: { type: 'string', description: 'Glob filter, e.g. "*.{ts,js}", "*.{docx,pdf}"' },
        maxResults: { type: 'number', description: 'Top candidate files to return (default 10, max 30)' },
        caseSensitive: { type: 'boolean', description: 'Match case exactly (default false)' },
      },
      required: ['query'],
    },
  },
  {
    name: 'list_files',
    description: 'List files and directories in the workspace, or filter filenames with a glob pattern. Large results are capped and report when truncated. Third-party dependency directories (node_modules, venv, target, dist, …) are skipped by default — pass one explicitly in `path` (or when the user asks to audit dependencies) to list it.',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Directory to list (relative to workspace). Default: workspace root' },
        recursive: { type: 'boolean', description: 'List recursively. Default: false' },
        pattern: { type: 'string', description: 'Optional glob filter for matching file paths, e.g. "**/*.ts"; returns files only (replaces the legacy glob_files entry)' },
        maxResults: { type: 'number', description: 'Maximum entries to return (default 2000, hard max 5000)' },
      },
      required: [],
    },
  },
  {
    name: 'execute_command',
    description: 'Execute a shell command in the workspace; returns stdout, stderr, and exit code. Shell is POSIX sh on macOS/Linux and Windows PowerShell on Windows (there `curl` aliases Invoke-WebRequest — use curl.exe or Invoke-RestMethod; bash heredocs, `VAR=x` prefixes and `$?` do not parse — keep Windows commands to simple one-liners). For anything longer than a one-liner (multi-line JS, heredocs, chained pipes), write a temporary `.mjs`/`.ps1` with write_file and run it. Plain calls must be non-interactive and finite; background:true starts a long-lived process (dev/static server, watcher) detached and returns {pid, logFile} — list/stop registered tasks with task_list/task_kill (activate via discover_tools). Guard: a single self-contained .html opens via its file:// path; anything needing a server (dev-server script, fetch(), ES modules, CORS) MUST go through http://localhost — never fake a preview with file://. Token discipline: prefer quiet flags (-q, --oneline, head/tail); redirect noisy output to a temp file and grep the relevant part. Keep the real exit status when piping through tail/grep/head (`set -o pipefail`, `${PIPESTATUS[0]}`) or say the check was inconclusive — a masked 0 is not a pass. After write_file/edit_file do NOT re-read the whole file to verify — the tool result is authoritative; use diff_files or a ranged read only for a targeted check.',
    input_schema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command to execute' },
        cwd: { type: 'string', description: 'Working directory (absolute path, or relative to workspace; default root)' },
        timeoutMs: { type: 'number', description: 'Kill the command after this many ms (default 120000, max 600000)' },
        background: { type: 'boolean', description: 'Run detached without waiting for exit — required for dev/static servers, watchers, or any command that never exits. Verify afterwards with a bounded probe (curl the port), then report the URL.' },
      },
      required: ['command'],
    },
  },
  {
    name: 'task_list',
    description: 'List background commands started via execute_command background:true in this session, each with pid, command, logFile, start time, and alive status (dead ones are pruned automatically). Use this to check on dev servers, watchers, or any detached process before killing or reusing it.',
    input_schema: {
      type: 'object',
      properties: {},
      required: [],
    },
  },
  {
    name: 'task_kill',
    description: 'Stop a background command started via execute_command background:true, by pid (see task_list). Sends SIGTERM on macOS/Linux; a clean stop for dev servers and watchers. Returns whether the process was killed.',
    input_schema: {
      type: 'object',
      properties: {
        pid: { type: 'number', description: 'Process id from task_list (or from the background execute_command result)' },
      },
      required: ['pid'],
    },
  },
  {
    name: 'create_directory',
    description: 'Create a directory (and any missing parent directories) in the workspace.',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Directory path relative to workspace root' },
      },
      required: ['path'],
    },
  },
  {
    name: 'diff_files',
    description: 'Show a unified diff between two files in the workspace.',
    input_schema: {
      type: 'object',
      properties: {
        pathA: { type: 'string', description: 'First file path relative to workspace' },
        pathB: { type: 'string', description: 'Second file path relative to workspace' },
      },
      required: ['pathA', 'pathB'],
    },
  },
  {
    name: 'researcher_web',
    description: 'Research a web question using search plus readable source evidence. Return cited sources, snippets, optional page content, retrieval time, and partial failures; prefer authoritative pages and do not repeat an unchanged query after a failure.',
    input_schema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Natural-language research question to verify on the web' },
        maxSources: { type: 'number', description: 'Maximum cited sources (default 5, max 8)' },
        fetchContent: { type: 'boolean', description: 'Fetch readable content from the top sources (default true)' },
        maxCharsPerSource: { type: 'number', description: 'Maximum extracted characters per source (default 4000)' },
        allowedDomains: { type: 'array', items: { type: 'string' }, description: 'Optional host allowlist for returned sources' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'researcher_docs',
    description: 'Research an API or library from documentation-focused web sources. Include the library, topic, optional version, source URLs, exact evidence snippets, partial failures, and conservative official/version evidence status; do not rely on an unversioned guess when a version is supplied.',
    input_schema: {
      type: 'object',
      properties: {
        library: { type: 'string', description: 'Library, framework, SDK, or tool name' },
        topic: { type: 'string', description: 'Specific API, feature, error, or implementation question' },
        version: { type: 'string', description: 'Optional installed or required version' },
        maxSources: { type: 'number', description: 'Maximum cited documentation sources (default 5, max 8)' },
        fetchContent: { type: 'boolean', description: 'Fetch readable content from the top documentation sources (default true)' },
        maxCharsPerSource: { type: 'number', description: 'Maximum extracted characters per source (default 4000)' },
        allowedDomains: { type: 'array', items: { type: 'string' }, description: 'Optional host allowlist; official domains are preferred by the query' },
      },
      required: ['library', 'topic'],
    },
  },
  {
    name: 'code_searcher',
    description: 'The single content-search entry for code and configuration: ripgrep-style regex over source files. Use it to find a symbol, string, or definition before reading files, then read only the hit window with read_file startLine/endLine instead of the whole file. Returns structured file paths, 1-indexed lines, columns, snippets, truncation state, and diagnostics; respects gitignore. Narrow with globs (e.g. ["*.ts", "!*.test.ts"]) when noise drowns the hits.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Literal or regular-expression query' },
        path: { type: 'string', description: 'Directory or file scope relative to workspace (default workspace root)' },
        globs: { type: 'array', items: { type: 'string' }, description: 'Optional include/exclude globs, e.g. ["*.ts", "!*.test.ts"]' },
        caseSensitive: { type: 'boolean', description: 'Whether matching is case-sensitive (default true)' },
        maxResults: { type: 'number', description: 'Maximum matches per file (default 15, max 100)' },
        globalMaxResults: { type: 'number', description: 'Maximum matches across all files (default 250, max 1000)' },
        timeoutSeconds: { type: 'number', description: 'Hard search timeout in seconds (default 10, max 30)' },
      },
      required: ['query'],
    },
  },
  {
    name: 'web_search',
    description: 'Web search. With a Serper or Tavily API key it uses those API backends first; otherwise free backends are tried in order (DuckDuckGo / Wikipedia / Bing / Sogou / Baidu / Brave, plus a Jina-proxy last resort); an intranet SearXNG instance is tried first when configured. If a search returns no results or fails, do NOT repeat the same or a near-identical query — rephrase it (broader terms, simpler wording, or English), or use web_fetch on a URL you expect to be authoritative. Never invent time-sensitive facts (future weather, current prices).',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query' },
        maxResults: { type: 'number', description: 'Max results (default 10, max 20)' },
      },
      required: ['query'],
    },
  },
  {
    name: 'web_fetch',
    description: 'Fetch and extract readable text from a text/HTML/JSON/PDF/feed page — optional selector (#id/.class/tag) scopes extraction, follows meta-refresh redirects and falls back across Jina Reader / Wayback Machine / Firecrawl when blocked or binary. Pages over ~8k characters auto-condense to key points (reply notes the original size); pass raw:true with maxChars for exact verbatim text. If nothing usable returns, do NOT retry the same URL — use web_search or pick another page; for a factual lookup no built-in tool serves, find a no-key API via the public-apis directory (github.com/public-apis/public-apis) and fetch its endpoint — never invent data.',
    input_schema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Full URL to fetch (https://...)' },
        selector: { type: 'string', description: 'Optional content scope: #id, .class, or a tag name (article, main)' },
        maxChars: { type: 'number', description: 'Max characters to return (default 20000, max 50000)' },
        raw: { type: 'boolean', description: 'Return raw page text instead of the auto-extracted summary; use when you need exact verbatim quotes (pair with maxChars)' },
      },
      required: ['url'],
    },
  },
  {
    name: 'discover_tools',
    description: 'Search the deferred tool catalog and ACTIVATE the matches for this session. The resident table carries the everyday loop; the long tail (git history/branches, deep research, document writers, network diagnostics, package sources, browser automation & screenshots, file downloads, topic file search), the capability tools (agent skill search/install, MCP server search/connect/register, channel setup, desktop control & pure window instances) and EVERY connected MCP server\'s tools live behind this index — query it before reporting that a capability is missing. Use it when the job matches one of those (e.g. "git commit", "docx", "diagnose network", "install skill", "mcp server", "configure channel") or names a capability/MCP tool. Returns each match\'s full schema; matches are immediately callable for the rest of the session.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Space-separated keywords matched against tool names and descriptions, e.g. "git commit", "docx write", "network diagnose", "browser navigate"' },
        limit: { type: 'integer', description: 'Maximum matches to activate (default 8, max 20)' },
      },
      required: ['query'],
    },
  },
  {
    name: 'recall_history',
    description: 'Read-only search over conversation content removed from the context window by compaction: evicted messages, cleared tool outputs, and earlier summaries. Use when you need an exact detail (a path, command output, error, or earlier decision) that is no longer visible, instead of re-running commands or re-reading files. Query is space-separated keywords matched case-insensitively; omit query to list the most recent entries. Does not change the conversation.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Space-separated keywords to match (all must appear); omit to list recent archived entries' },
        role: { type: 'string', enum: ['user', 'assistant', 'tool', 'summary'], description: 'Optional filter by entry kind: user / assistant / tool / summary' },
        limit: { type: 'integer', description: 'Maximum matches (default 8, max 20)' },
      },
    },
  },
  {
    name: 'presentation_guide',
    description: 'Pull the per-form guide for a presentation form deliverable in the reply. Core cards: table, image, fold, image_gen, ascii. Rich forms (mermaid/puml diagrams, chart, map, svg/paint, html, math, routing) are ON by default and outrank plain text when content is visual — charts and diagrams render inline. Each card gives when the form fits or not, exact syntax, and failure behavior. Call with no form for the catalog, or a form id / alias / family name.',
    input_schema: {
      type: 'object',
      properties: {
        form: { type: 'string', description: 'A form id (e.g. "table", "image", "ascii", "chart"), an alias (e.g. "plantuml"), or a family name. Omit for the catalog index.' },
      },
    },
  },
  {
    name: 'web_public_api',
    description: 'Structured-data lookup through curated no-key public APIs: weather, air quality, geocode, news, wiki, IP, FX, stock, GitHub, World Bank economic indicators (GDP / population / unemployment / inflation). Use for concrete factual lookups like "北京天气", "北京PM2.5", "中国GDP是多少", "100 usd to cny", or "苹果股价" — returns ready-to-use formatted data directly. When no structured source matches, it automatically falls back to web search (disable with searchOnMiss:false). Not for general discovery or ambiguous questions — use researcher_web for those. When no built-in source fits a factual lookup either, consult the public-API directories (github.com/public-apis/public-apis — large curated list by category; some entries are stale or need a key, prefer auth: "No"; github.com/n0shake/Public-APIs as supplement) for a no-key API and fetch its documented endpoint with web_fetch — NEVER invent data; if only key-gated APIs fit, say so and ask whether the user can provide a key.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'The lookup question, e.g. "北京明天天气" or "100 usd to cny"' },
        category: { type: 'string', enum: ['weather', 'geocode', 'news', 'wiki', 'ip', 'fx', 'stock', 'github'], description: 'Optional intent override; defaults to automatic classification' },
        location: { type: 'string', description: 'Optional city for weather when the query has none (defaults to the configured location)' },
        searchOnMiss: { type: 'boolean', description: 'Fall back to web search when no structured source matches (default true)' },
      },
      required: ['query'],
    },
  },
  {
    name: 'web_scrape',
    description: 'Fetch a KNOWN URL and extract readable text: strips navigation/boilerplate, supports an optional #id/.class/tag selector, auto-formats RSS/Atom feeds and JSON, follows meta-refresh redirects, extracts text-based PDFs directly, and falls back across Jina Reader (free) → Wayback Machine → Firecrawl (optional key) for blocked, removed, JS-heavy, or binary pages. Pages longer than ~8k characters are auto-condensed to key points (the reply notes this); pass raw:true for exact verbatim text. Use when you already have the URL; use researcher_web when you need to find one.',
    input_schema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Full URL to fetch (https://...)' },
        selector: { type: 'string', description: 'Optional scope: #id, .class, or a tag name (article, main)' },
        maxChars: { type: 'number', description: 'Max characters to return (default 20000, max 50000)' },
        raw: { type: 'boolean', description: 'Return raw page text instead of the auto-extracted summary; use when you need exact verbatim quotes (pair with maxChars)' },
      },
      required: ['url'],
    },
  },
  {
    name: 'download_file',
    description: '下载网络资源（文件/压缩包/模型权重/数据集/安装包/图片/视频）到本机：支持大文件、断点续传、多线程加速；自动携带同源 Referer 与浏览器 UA 过防盗链。用户说「下载 xxx」或给出 http(s) 链接时使用。失败依次换用 原生多线程 → curl → aria2c → wget 重试；完成后返回本机完整文件路径。',
    input_schema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '资源 URL（http:// 或 https:// 开头）' },
        destination: { type: 'string', description: '保存目录：绝对路径，或 "downloads"（默认下载目录）/ "workspace"（当前项目）' },
        filename: { type: 'string', description: '可选文件名，默认从 URL 推断' },
        connections: { type: 'number', description: '并行线程数（默认 4；1 = 单线程）' },
        resume: { type: 'boolean', description: '断点续传（默认 true）' },
        proxy: { type: 'string', description: '可选代理地址（http/https/socks5）；留空沿用环境变量，内网地址自动直连' },
      },
      required: ['url'],
    },
  },
  {
    name: 'glob_files',
    description: 'Find files matching a glob pattern. Returns sorted file paths relative to workspace. Paths under dependency directories (node_modules, venv, target, vendor, …) are excluded unless `pattern`/`path` names one explicitly.',
    input_schema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Glob pattern, e.g. "**/*.ts"' },
        path: { type: 'string', description: 'Directory to search within (default: workspace root)' },
        maxResults: { type: 'number', description: 'Max results (default 200)' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'replace_files',
    description: 'Batch string replacement across multiple files. Replaces oldString with newString in each file independently.',
    input_schema: {
      type: 'object',
      properties: {
        files: { type: 'array', items: { type: 'string' }, description: 'Array of file paths (relative to workspace) to process' },
        oldString: { type: 'string', description: 'Exact string to find and replace in each file' },
        newString: { type: 'string', description: 'Replacement string' },
        allowMultiple: { type: 'boolean', description: 'Replace all occurrences in each file. Default: false' },
      },
      required: ['files', 'oldString', 'newString'],
    },
  },
  {
    name: 'git_diff',
    description: 'Show git diff (unstaged changes). Set staged=true for staged changes.',
    input_schema: {
      type: 'object',
      properties: {
        staged: { type: 'boolean', description: 'Show staged changes' },
        path: { type: 'string', description: 'Limit to a file path' },
      },
    },
  },
  {
    name: 'git_log',
    description: 'Show recent git commit history.',
    input_schema: {
      type: 'object',
      properties: {
        maxCount: { type: 'integer', description: 'Max commits (default 10)' },
        oneline: { type: 'boolean', description: 'One line per commit' },
      },
    },
  },
  {
    name: 'git_status',
    description: 'Show working tree status — modified, added, deleted, and untracked files.',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'git_commit',
    description: 'Stage changes and create a git commit in the workspace repository (must already be a git repo). Pass paths to stage specific files, or omit paths to stage every change. Write the message as a concise summary line of WHY the change matters (no AI-attribution trailers). Pre-commit review (automatic — your call, never wait to be asked): before the FIRST commit of a non-trivial change, delegate a one-shot review to code_reviewer (when that tool exists) with the pending scope, read its VERDICT: PASS / FAIL, and fix every blocking finding before committing; PASS, reviewer unavailable, or trivial changes commit right away. Review once per task and cite the verdict when reporting. Never force-push or amend published history.',
    input_schema: {
      type: 'object',
      properties: {
        message: { type: 'string', description: 'Commit message — a concise summary line of why this change matters' },
        paths: { type: 'array', items: { type: 'string' }, description: 'Optional file paths to stage (workspace-relative). Omit to stage all changes.' },
      },
      required: ['message'],
    },
  },
  {
    name: 'git_branch',
    description: 'Create, switch to, or list git branches in the workspace repository.',
    input_schema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['create', 'switch', 'list'], description: 'create = new branch and switch to it; switch = check out an existing branch; list = local branches' },
        name: { type: 'string', description: 'Branch name (required for create and switch)' },
      },
      required: ['action'],
    },
  },
  {
    name: 'sys_info',
    description: 'Get operating system information: timezone (IANA name), language/locale, character encoding, public IP (masked — last octet redacted) with city-level geolocation, current time, OS version, network state (system/env proxy, VPN, domestic/international reachability), installed runtimes (node/bun/python3/rustc/git versions), the user\'s configured location, and the live LLM prompt budget (context window / output reserve, with the model family ceilings — call it before tuning ~/.pure/config.json budget keys), and the active model\'s capability verdict (which manifest rule matched, whether it takes reasoning parameters, whether it accepts images — unknown is reported as unknown, not as unsupported). When the user asks for the current time, date, timezone, language, OS version, network/proxy status, a runtime version, a git capability, or anything that depends on where the user is (trip planning, weather, local services), call sys_info() FIRST — never guess from your training data.',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'create_document',
    description: 'Create a REAL office document file (.pptx / .docx / .xlsx) on disk from a structured specification. Use when the user asks to create/generate a presentation, document, spreadsheet, report, or slide deck. Provide a JSON `spec` describing the document content; the tool generates the actual binary file and returns its full path. The user can then open it in PowerPoint / Word / Excel.',
    input_schema: {
      type: 'object',
      properties: {
        format: { type: 'string', enum: ['pptx', 'docx', 'xlsx'], description: 'Output file format' },
        path: { type: 'string', description: 'Output file path. Absolute paths land exactly there. A relative path is anchored to the session workspace when one is active, and to ~/Downloads otherwise (a bare desktop session has no workspace — "output.pptx" means ~/Downloads/output.pptx there). "~/..." and "$HOME/..." also work. The tool result reports the concrete path — quote THAT, never restate your input path.' },
        spec: {
          type: 'object',
          description: 'Document content specification. For pptx: { slides: [{ title, content: [bullet1, bullet2, …] }] }. For docx: { sections: [{ type: "heading"|"paragraph"|"bullet"|"pageBreak", text, level? }] }. For xlsx: { sheets: [{ name, rows: [[cell,…],…] }] }.',
        },
      },
      required: ['format', 'path', 'spec'],
    },
  },
{
    name: 'diagnose_network',
    description: 'Diagnose WHY a URL is unreachable, layer by layer: DNS (via four parallel DoH resolvers — never getaddrinfo, which asks a possibly-poisoned resolver) → TCP :443 → TLS handshake with SNI and certificate-to-hostname match → real HTTP GET. Use it the moment a fetch/download/clone fails instead of retrying or blindly switching mirrors: it is the only way to tell DNS poisoning apart from silently-dropped SYNs, a refused port, a TLS reset, and a CDN 403. Reports which layer failed, the confidence, the real IPs from DoH (report only — never dial them with hand-built Host/SNI headers), what could not be checked on this machine, and actionable fixes. Verdict is deliberately conservative: all four steps must pass to call a target reachable, because calling "unreachable" reachable costs a slow-but-working mirror, while calling "unreachable" reachable-cost-free costs a 10-minute download timeout. Private/loopback/link-local and bare-IP targets are refused (this is not an intranet scanner or an SSRF vector). DNS is diagnosed only, never taken over: it will not edit /etc/hosts, install a CA, or change system DNS.',
    input_schema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'The URL or domain to diagnose, e.g. "https://registry.npmjs.org" or "registry.npmjs.org". http/https only; private addresses and bare IPs are refused.' },
        allowlist: { type: 'array', items: { type: 'string' }, description: 'Optional host allowlist — only these hosts (and their subdomains) will be probed.' },
        denylist: { type: 'array', items: { type: 'string' }, description: 'Optional host denylist; takes precedence over the allowlist.' },
        port: { type: 'number', description: 'TCP/TLS port to probe. Default: 443.' },
        humanReadable: { type: 'boolean', description: 'Append a numbered, human-facing fix list (change proxy / change mirror / who to ask) below the structured result. Default: false' },
      },
      required: ['target'],
    },
  },
  {
    name: 'switch_package_source',
    description: 'Find a faster/reachable package or code source (npm, pip, cargo, go, docker, maven, composer, rubygems, huggingface, github) and switch to it — the chsrc capability, reimplemented as a tool rather than a forked CLI. Defaults to scope:"session": nothing is written to disk and no command is spawned; the returned environment variables are applied automatically to later execute_command calls in this session and disappear when the process exits. scope:"file" writes a real config file and is refused unless you pass confirm:true AND dry_run:false, and it always records an undo entry in ~/.pure/source-switch-journal.jsonl first (rollback means deleting the key, not writing the upstream URL back). With source:"auto" it benchmarks candidates in parallel (concurrent, inside one 8s budget) and only ranks sources that returned a real response — a 401/403/404 still proves the link works, but a "200 Connection established" CONNECT-tunnel reply is not a real response. Trust tiers: T0 official-origin and T1 institutional mirrors are automatic; T2 third-party charity proxies (ghfast.top and friends — roughly half are dead) are OFF by default and require an explicit opt-in, and even then binaries must be sha256-verified. Never writes OS package-manager, docker daemon, nix, brew/nvm/rustup or NuGet configuration. IMPORTANT for npm: package-lock.json pins every resolved URL, so switching the registry alone does nothing until the lockfile is regenerated or you pass --registry= for that one command.',
    input_schema: {
      type: 'object',
      properties: {
        ecosystem: { type: 'string', enum: ['npm', 'pip', 'cargo', 'go', 'docker', 'maven', 'composer', 'rubygems', 'huggingface', 'github'], description: 'Which ecosystem to re-source.' },
        source: { type: 'string', description: '"auto" (benchmark the candidate mirrors and pick the fastest that actually answers — the default), "default" (the ecosystem\'s first choice), or an exact registry/index URL. A URL outside the vetted list is treated as T3 user-supplied: allowed at session scope, refused at file scope.' },
        scope: { type: 'string', enum: ['session', 'file'], description: 'session (default) = return environment variables only, nothing persisted. file = really write the config file; requires confirm:true and dry_run:false.' },
        dry_run: { type: 'boolean', description: 'Produce the plan without applying it. scope:"file" defaults to true (must be false, with confirm:true, to write); scope:"session" defaults to false (env applied to later execute_command calls); pass true there to preview without injecting.' },
        confirm: { type: 'boolean', description: 'The user has explicitly approved a file-level change. Required for scope:"file"; without it nothing is written.' },
        enabledTrustTiers: { type: 'array', items: { type: 'string', enum: ['t0', 't1', 't2', 't3'] }, description: 'Trust tiers to unlock. Defaults to ["t0","t1"]; T2 (third-party charity proxies) and T3 (user-supplied) are off unless listed here.' },
      },
      required: ['ecosystem'],
    },
  },
  {
    name: 'browser',
    description: 'Drive a headless Chrome in this workspace: navigate to a URL or a local file, click, type into inputs, run JavaScript in the page, and screenshot what is on screen. Use it to check your own visual output (open the page you just wrote and look at it before calling it done), fill and submit forms, or read JS-heavy pages that web_fetch cannot render. Actions: navigate (url), click (CSS selector), type (selector + text), evaluate (js expression), screenshot (fullPage optional). The browser session stays warm between calls; screenshots come back as images you can see. Requires a local Chrome/Chromium install.',
    input_schema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['navigate', 'click', 'type', 'evaluate', 'screenshot'], description: 'The action to perform' },
        url: { type: 'string', description: 'navigate: the URL (https://...) or local file path to open' },
        selector: { type: 'string', description: 'click/type: CSS selector of the target element' },
        text: { type: 'string', description: 'type: text to enter into the element' },
        expression: { type: 'string', description: 'evaluate: JavaScript expression to run in the page; its return value comes back to you' },
        fullPage: { type: 'boolean', description: 'screenshot: capture the whole scrollable page instead of just the viewport' },
      },
      required: ['action'],
    },
  },
  {
    name: 'screenshot',
    description: 'Take a screenshot of a web URL, a local HTML file, or the current headless-browser page, returned as an image you can see. Pass url for a page, path for a local file (file:// is added for you), or neither to capture whatever the browser session currently shows. Requires a local Chrome/Chromium install.',
    input_schema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Web URL to open and capture' },
        path: { type: 'string', description: 'Local HTML (or file) path to open and capture' },
        fullPage: { type: 'boolean', description: 'Capture the whole scrollable page instead of just the viewport' },
      },
    },
  },
  {
    name: MERGE_BRANCH_TOOL_NAME,
    description: 'Merge a delegated branch\'s held edits into the session tree. Only the parent may call this — never from a subagent. Pass the call_id from the delegation receipt; omit paths to merge everything the branch changed, or pass a subset. This is a WRITE action (permission-gated) and all-or-nothing: if any path conflicts or cannot be written, NOTHING is merged and the branch account stays intact. Do not call it while the branch is still running. A branch whose edits were never merged stays unmerged until the session ends; use the change set summary in the delegation result to decide.',
    input_schema: {
      type: 'object',
      properties: {
        call_id: { type: 'string', description: 'The delegation call_id (from the acceptance receipt or the subagent result) whose branch account should be merged' },
        paths: { type: 'array', items: { type: 'string' }, description: 'Optional subset of branch paths to merge; omitted means all pending paths' },
      },
      required: ['call_id'],
    },
  },
] as const satisfies readonly ToolDefinition[];

/** Side-effect / write classification per tool (same table the CLI and GUI
 * adapters used to maintain independently). */
export const PUBLIC_TOOL_NAMES = new Set([
  'read_file', 'write_file', 'edit_file', 'find_files', 'list_files', 'execute_command',
  'create_directory', 'diff_files', 'researcher_web', 'researcher_docs',
  'code_searcher', 'glob_files', 'replace_files', 'git_diff', 'git_log',
  'git_status', 'git_commit', 'git_branch', 'sys_info', 'generate_image', 'web_public_api', 'web_scrape', 'download_file', 'create_document',
  'diagnose_network', 'switch_package_source',
  // 2026-10-31 审计（批次1 P0-1）：web_search/web_fetch 一直是按一线工具
  // 维护的（独立实现、TOOL_TAGS/元数据齐全、提示词多处指引、设置页 web 组
  // 早就列名），此前漏在公开集外——提示词教模型调用模型看不见的工具。
  'web_search', 'web_fetch',
  // P3-1：桌面逆向/扩展工具链移出默认目录，仅在显式可选工具包
  // PURE_DESKTOP_APP_TOOLKIT=1 开启时注册并进入 discover 目录（见
  // shared/desktopAppToolkit.ts）；名称仍留在公开集，开启后权限与执行面不变。
  'app_probe', 'binary_query', 'desktop_ui_map', 'app_runtime_probe', 'app_copy', 'app_verify', 'app_rollback',
  // W4 视觉闭环（2026-11-04）：browser/screenshot 走 deferred 目录（不进
  // CORE 常驻），模型判断要看渲染结果时经 discover_tools 激活。
  'browser', 'screenshot',
  // 后台任务闭环（2026-11-08）：execute_command background:true 的登记表
  // 管理（列表/停止）。同为 deferred——只有真的起过后台任务的回合才需要
  // 见到它们，execute_command 的返回体与 schema 已带指引。
  'task_list', 'task_kill',
  // 工具 deferred 化（框架改革三期）：discover_tools 是常驻的目录索引工具，
  // 长尾内置工具与 MCP 工具经它搜索并激活后才进模型可见清单。
  'discover_tools',
  // 表现形式库（2026-11-02 docs/presentation-capability-library.md）：常驻的
  // 语义卡索引工具——展现是 push 型输出语法不是工具，所以它跟 discover_tools
  // 一样常驻可见、注册表自持执行。
  'presentation_guide',
  // P2-3：已驱逐历史只读回取，注册表自持执行；常驻才能让模型在细节丢失时
  // 知道有这条通道，而不是凭印象重跑命令。
  'recall_history',
  // B-P3a-3：模型显式合并支账的写工具。不进 CORE——只有 overlay 开过、
  // 真有支账的会话才需要它，常驻会让没有支的工作流白付一个写工具的预算。
  MERGE_BRANCH_TOOL_NAME,
]);

/**
 * 工具 deferred 化（框架改革三期 docs/framework-reform-2026-11.md）：常驻
 * 工具表只带日常回路的工具（文件读写改/定位/搜索、shell、网页搜索/抓取、
 * 下载、目录索引 discover_tools、条件注册的 generate_image）；长尾内置工具
 * 与所有 MCP 工具留在注册表里但**不进模型可见清单**，经 discover_tools
 * 搜索并激活后才出现在后续请求的 tools 数组里。动态能力工具（skill/MCP
 * 获取回路）整体常驻——二期刚把获取令教学放进去，闸门另有人管。
 * ToolRegistry.getTools() 按这套集合裁剪；执行面（execute 按注册表名查）
 * 不受影响——激活只改可见性，不改能力。
 */
/** 执行面保留、但对模型完全不可见的工具：既不在常驻清单，也不进 discover 候选。
 *  与「deferred」不同——deferred 有发现路径，hidden 没有。 */
/** P3-5：合并进其它入口后保留执行兼容的旧别名，默认不进目录也不进常驻。
 *  web_scrape 的能力已并入 web_fetch（selector/feed/JSON/PDF）；glob_files 的
 *  过滤已并入 list_files 的 pattern 参数。设置 PURE_LEGACY_TOOL_ALIASES=1 可把
 *  它们重新放回 deferred 目录（仍非常驻），方便旧流程显式找回。 */
export const LEGACY_TOOL_ALIASES: ReadonlySet<string> = new Set(['web_scrape', 'glob_files']);

/** P3-5：按 P0-3 使用面数据从常驻清单移到 deferred 的长尾工具；执行能力不变，
 *  经 discover_tools 激活。设置 PURE_TAIL_TOOLS_RESIDENT=1 可退回常驻。 */
export const TAIL_DEFERRED_TOOLS: ReadonlySet<string> = new Set(['find_files', 'download_file']);

function envFlagOne(switchName: string): boolean {
  return hostEnv()?.[switchName] === '1';
}

export function legacyToolAliasesVisible(): boolean {
  return envFlagOne('PURE_LEGACY_TOOL_ALIASES');
}

export function tailToolsResidentEnabled(): boolean {
  return envFlagOne('PURE_TAIL_TOOLS_RESIDENT');
}

/** 对模型完全不可见的工具：即使有 discover_tools 也不出现（search_files 永久隐藏；
 *  旧别名仅在显式开关打开时恢复目录可见性）。 */
export const HIDDEN_TOOL_NAMES: ReadonlySet<string> = new Set(['search_files', ...LEGACY_TOOL_ALIASES]);

export function isHiddenToolName(name: string): boolean {
  if (!HIDDEN_TOOL_NAMES.has(name)) return false;
  if (LEGACY_TOOL_ALIASES.has(name) && legacyToolAliasesVisible()) return false;
  return true;
}

export const CORE_TOOL_NAMES: ReadonlySet<string> = new Set([
  'read_file', 'write_file', 'edit_file', 'execute_command',
  // 结构性定位回常驻（2026-11-17）：中大型项目的理解成本集中在「工作区长
  // 什么样、有哪些文件」——这两个工具被 deferred 化后，模型要先猜关键词或
  // 额外调一次 discover_tools 才能回答最基本的「目录里有什么」，首轮空转
  // 直接吃掉理解预算。它们无副作用、schema 很小，常驻代价远低于误解成本。
  // P3-5 收紧：glob_files 并入 list_files(pattern)，find_files 与 download_file
  // 按 P0-3 低使用量退回 deferred；需要时经 discover_tools 激活或开开关恢复。
  'list_files',
  'code_searcher', 'web_search', 'web_fetch',
  // 收尾三件回常驻（2026-11-22）：编码任务的最后一步总是「看改了什么 → 提交」或
  // 「看当前状态」。deferred 化后每次收尾都要先 discover_tools 激活一次，白付
  // 一轮；三者 schema 很小，常驻代价低于这轮成本。git_log/git_branch 仍是长尾。
  'git_status', 'git_diff', 'git_commit',
  'discover_tools', 'presentation_guide', 'recall_history', 'generate_image',
]);

/**
 * Text-to-image tool schema. NOT part of BUILT_IN_TOOL_DEFS: it is only
 * advertised to the model when the connected provider/model supports image
 * generation (see imageGenEnabled / imageGenModelFor in providers.ts). When
 * unavailable, models answer image requests with ```svg blocks instead — the
 * SVG output contract is the automatic fallback (see promptLayers.ts).
 */
export const IMAGE_GEN_TOOL_DEF: ToolDefinition = {
  name: 'generate_image',
  description: 'Generate an image (PNG/JPEG) with the connected provider\'s text-to-image model and render it in the chat. Use this ONLY to CREATE new images from a text prompt — icon/logo/illustration/photo/poster requests ("创作一个小狗图标", "生成一张 xxx 图片"). This tool never explains or analyzes a picture: when the user attached an image and asks what it is / to describe or interpret it, answer directly from the attachment and do NOT call this tool. Never emit ```svg blocks for image requests while this tool is available — SVG is only for hand-drawn diagrams (flowcharts, architecture), and for falling back when this tool fails.',
  input_schema: {
    type: 'object',
    properties: {
      prompt: { type: 'string', description: 'Detailed description of the image to generate. Describe subject, style, colors, composition, text to include, and aspect ratio as precisely as the user asked' },
      n: { type: 'integer', description: 'Number of images to generate (default 1, max 4)' },
      size: { type: 'string', description: 'Output size, e.g. 1024x1024, 1024x1792, 1792x1024 (provider-dependent; default 1024x1024)' },
    },
    required: ['prompt'],
  },
};

export function isPublicToolName(name: string): boolean {
  return PUBLIC_TOOL_NAMES.has(name);
}

export interface ToolSideEffectMetadata {
  sideEffects: boolean;
  isWrite: boolean;
}

/**
 * Per-tool side-effect metadata (drives the pre-write snapshot). The
 * `satisfies` guard makes completeness a COMPILE error: adding a built-in
 * tool to BUILT_IN_TOOL_DEFS without its entry here (or vice versa) fails
 * typecheck, mirroring the enforcement TOOL_TAGS already gets from
 * Record<BuiltinToolName, …> in ToolRegistry.ts. The export stays widened to
 * Record<string, …> so runtime lookups for MCP / dynamic tool names work.
 */
const TOOL_METADATA_TABLE = {
  read_file: { sideEffects: false, isWrite: false },
  write_file: { sideEffects: true, isWrite: true },
  edit_file: { sideEffects: true, isWrite: true },
  search_files: { sideEffects: false, isWrite: false },
  find_files: { sideEffects: false, isWrite: false },
  list_files: { sideEffects: false, isWrite: false },
  execute_command: { sideEffects: true, isWrite: true },
  git_diff: { sideEffects: false, isWrite: false },
  git_log: { sideEffects: false, isWrite: false },
  git_status: { sideEffects: false, isWrite: false },
  // Git writes: they mutate repository state, not workspace files, so the
  // pre-write file snapshot has nothing to capture — but the write
  // classification must hold so both runtimes gate them like writes.
  git_commit: { sideEffects: true, isWrite: true },
  git_branch: { sideEffects: true, isWrite: true },
  create_directory: { sideEffects: true, isWrite: true },
  diff_files: { sideEffects: false, isWrite: false },
  researcher_web: { sideEffects: false, isWrite: false },
  researcher_docs: { sideEffects: false, isWrite: false },
  code_searcher: { sideEffects: false, isWrite: false },
  web_search: { sideEffects: false, isWrite: false },
  web_fetch: { sideEffects: false, isWrite: false },
  // 桌面应用探索：只读目标应用；AppMap 只写 ~/.pure/appmap 缓存目录，不进工作区快照。
  app_probe: { sideEffects: false, isWrite: false },
  binary_query: { sideEffects: false, isWrite: false },
  // UI 映射只读；runtime probe 会启动/观察外部进程（EXTERNAL，非工作区写）。
  desktop_ui_map: { sideEffects: false, isWrite: false },
  app_runtime_probe: { sideEffects: true, isWrite: false },
  // 副本/回滚只写 ~/.pure/appmap 工作区；验证跑外部命令但不写工作区。
  app_copy: { sideEffects: true, isWrite: true },
  app_verify: { sideEffects: true, isWrite: false },
  app_rollback: { sideEffects: true, isWrite: true },
  // discover_tools is the registry-owned catalog index: pure read, executed
  // inside ToolRegistry itself (never reaches the delegate adapters).
  discover_tools: { sideEffects: false, isWrite: false },
  // presentation_guide is registry-owned too (the card catalog lives in
  // shared/presentationLibrary.ts): pure read, never reaches the delegates.
  presentation_guide: { sideEffects: false, isWrite: false },
  // P2-3 recall_history 同样由注册表自持执行，只读内存归档，纯读。
  recall_history: { sideEffects: false, isWrite: false },
  web_public_api: { sideEffects: false, isWrite: false },
  web_scrape: { sideEffects: false, isWrite: false },
  glob_files: { sideEffects: false, isWrite: false },
  replace_files: { sideEffects: true, isWrite: true },
  sys_info: { sideEffects: false, isWrite: false },
  // Writes real office files (docx/xlsx/pptx) into the workspace.
  create_document: { sideEffects: true, isWrite: true },
  // Image generation hits a paid provider API but never touches the workspace.
  generate_image: { sideEffects: false, isWrite: false },
  // W4 visual loop: browser actions mutate page state (external), never the
  // workspace; screenshot is a pure observation.
  browser: { sideEffects: true, isWrite: false },
  screenshot: { sideEffects: false, isWrite: false },
  // Background task registry: list is a pure observation; kill stops a
  // process the session itself started (external state, not workspace).
  task_list: { sideEffects: false, isWrite: false },
  task_kill: { sideEffects: true, isWrite: false },
  download_file: { sideEffects: true, isWrite: true },
  // diagnose_network only observes the network, so it stays a pure read.
  // switch_package_source can rewrite the user's ~/.npmrc / pip.conf /
  // config.toml at scope=file, so it is declared a write. The scope-sensitive
  // split lives in ToolRegistry's tags + riskLevel (see the note there): this
  // map feeds UI affordances, and reporting it as read-only there would hide
  // the write from anyone reading the metadata instead of gating on it.
  diagnose_network: { sideEffects: false, isWrite: false },
  switch_package_source: { sideEffects: true, isWrite: true },
  // 合并把支账的字节真正落进会话树：写分类必须为真（写锁/快照/权限闸都靠它）。
  [MERGE_BRANCH_TOOL_NAME]: { sideEffects: true, isWrite: true },
  // `generate_image` is not in the defs array (it is advertised conditionally
  // from IMAGE_GEN_TOOL_DEF), but adapters still look up its metadata, so the
  // key union extends the def names by exactly that one name — anything else
  // missing or extra is a compile error.
} satisfies Readonly<Record<(typeof BUILT_IN_TOOL_DEFS)[number]['name'] | DesktopAppToolName | 'generate_image', ToolSideEffectMetadata>>;

export const TOOL_METADATA: Readonly<Record<string, ToolSideEffectMetadata>> = TOOL_METADATA_TABLE;
