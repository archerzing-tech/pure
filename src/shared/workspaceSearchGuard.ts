// src/shared/workspaceSearchGuard.ts
// 空工作区宽范围搜索收口（2026-12-25 4.14.2 复测第 3 项）。
//
// 判例：新会话未选工作区，模型相对路径读失败 3 次后执行
// `find /Users/ericever -maxdepth 5` 找项目，再按绝对路径重读同一批文件——
// 一次全盘扫描把探索成本放大数倍。产品语义仍是「新会话独立、不继承旧工作区」
// （见 src/ui/main.ts 的 newChatSession），所以这里不猜项目在哪，只确定性
// 拦下「对家目录/盘符根做递归搜索」这一类动作，并把出路交还模型：问用户选
// 工作区或给路径，不要扫整个主目录。

export interface BroadSearchDecision {
  refuse: boolean;
  message: string;
}

function collapseDots(path: string): string {
  const absolute = path.startsWith('/');
  const parts: string[] = [];
  for (const seg of path.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      // 相对路径开头的 `..` 保留：它代表「在工作区之外」，不能折叠掉这个事实。
      if (parts.length > 0 && parts[parts.length - 1] !== '..') parts.pop();
      else if (!absolute) parts.push('..');
      continue;
    }
    parts.push(seg);
  }
  return `${absolute ? '/' : ''}${parts.join('/')}`;
}

function normalizeTarget(raw: string): string {
  let t = raw.trim().replace(/^['"]|['"]$/g, '').replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  if (t.length > 1) t = t.replace(/\/+$/, '');
  if (!t) return t;
  // `~`、`$HOME`、`%USERPROFILE%` 是「就是家目录」的记号：`~/..` 折叠会把 `~`
  // 也消掉（变成空串），于是漏拦。这类前缀保留原样，交给 isBroadSearchRoot。
  if (/^(?:~|\$\{?HOME\}?|%USERPROFILE%)/i.test(t)) return t;
  return collapseDots(t);
}

function canonicalRoot(raw: string): string {
  return normalizeTarget(raw).replace(/^\/private\/var(?=\/|$)/, '/var').replace(/^\/private\/tmp(?=\/|$)/, '/tmp');
}

function pathInsideDir(filePath: string, dir: string | undefined): boolean {
  if (!dir) return false;
  const file = canonicalRoot(filePath).toLowerCase();
  const root = canonicalRoot(dir).toLowerCase();
  if (!file || !root) return false;
  return file === root || file.startsWith(`${root}/`);
}

/** 应用临时工作区（无用户工作区时的 session hex 目录）：模型不应从它向上
 *  爬出工作区去找项目（2026-12-25 复测：拦了 home 扫描后改为 list_files
 *  `.pure/workspace` 根目录，一次列目录仍把探索成本放大）。 */
function isTempWorkspaceDir(dir: string | undefined): boolean {
  if (!dir) return false;
  return /\/\.pure\/workspace\/[0-9a-f]{8,}$/i.test(canonicalRoot(dir));
}

/** 目标是不是主目录、文件系统根，或应用临时工作区的祖先目录（而不是工作区内的子目录）。 */
export function isBroadSearchRoot(raw: string, workspaceDir?: string): boolean {
  const t = normalizeTarget(raw);
  if (!t) return false;
  if (t === '~' || t.startsWith('~/')) return true;
  if (/^\$(?:\{HOME\}|HOME)(?:\/|$)/.test(t) || /^%USERPROFILE%/i.test(t)) return true;
  if (t === '/') return true;
  // /Users、/Users/<name>、/home、/home/<name>
  if (/^\/(?:Users|home)(?:\/[^/]+)?$/i.test(t)) return true;
  // Git Bash 盘符风格：/c/Users、/c/Users/<name>
  if (/^\/[A-Za-z]\/Users(?:\/[^/]+)?$/i.test(t)) return true;
  // Windows 盘符根 C: 或 C:/，以及 C:/Users[/<name>]
  if (/^[A-Za-z]:$/.test(t)) return true;
  if (/^[A-Za-z]:\/Users(?:\/[^/]+)?$/i.test(t)) return true;
  // 相对父目录：从工作区（尤其是空的临时工作区）往上一跳就开始在别处扫了。
  if (/^\.\.(?:\/|$)/.test(t)) return true;
  if (isTempWorkspaceDir(workspaceDir)) {
    const target = canonicalRoot(t).toLowerCase();
    const ws = canonicalRoot(workspaceDir!).toLowerCase();
    // 临时工作区的严格祖先（.pure/workspace、.pure、用户主目录…）：不许向上爬。
    if (target && target !== ws && ws.startsWith(`${target}/`)) return true;
  }
  return false;
}

function tokensOf(segment: string): string[] {
  return segment
    .split(/\s+/)
    .map((token) => token.replace(/^['"]|['"]$/g, ''))
    .filter(Boolean);
}

function skipLaunchPrefix(tokens: string[]): number {
  let i = 0;
  while (i < tokens.length && (
    /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]!)
    || ['time', 'nohup', 'sudo', 'env', 'command'].includes(tokens[i]!.toLowerCase())
  )) i++;
  return i;
}

/** 从一个命令行段里取「被递归搜索的目标目录」（没有显式目标返回 null）。 */
function searchTargets(segment: string): string[] {
  const tokens = tokensOf(segment);
  if (tokens.length === 0) return [];
  const start = skipLaunchPrefix(tokens);
  const commandWord = (tokens[start] ?? '').replace(/\\/g, '/').split('/').pop()!.toLowerCase();
  const args = tokens.slice(start + 1);
  const targets: string[] = [];
  const positional = (items: string[]): string[] => items.filter((item) => !item.startsWith('-'));
  const valuesAfterFlag = (flag: string): string[] => {
    const out: string[] = [];
    for (let i = 0; i < args.length; i++) {
      if (args[i]!.toLowerCase() === flag && i + 1 < args.length) out.push(args[i + 1]!);
    }
    return out;
  };
  const hasFlag = (...flags: string[]): boolean => args.some((arg) => flags.includes(arg.toLowerCase()));

  if (commandWord === 'find') {
    // 跳过 find 的全局选项（-L / -H 等）后，第一个非选项就是起始路径。
    for (const arg of args) {
      if (arg.startsWith('-')) continue;
      targets.push(arg);
      break;
    }
    return targets;
  }
  if (commandWord === 'grep' || commandWord === 'egrep' || commandWord === 'fgrep') {
    if (!hasFlag('-r', '-R', '--recursive', '-rn', '-nr', '-Rn', '-nR')) return [];
    // grep [opts] PATTERN [PATH...]：第一个位置参数是模式，其后才是目标。
    const pos = positional(args);
    targets.push(...pos.slice(1));
    return targets;
  }
  if (commandWord === 'rg' || commandWord === 'ripgrep') {
    // rg 默认递归；位置参数是 PATTERN [PATH...]。
    const pos = positional(args);
    targets.push(...pos.slice(1));
    return targets;
  }
  if (commandWord === 'findstr') {
    if (!hasFlag('/s')) return [];
    // findstr 形态多样（findstr /s /i PATTERN PATH）：位置参数第一个是模式，
    // 其后的才是目标；显式绝对路径也可能直接出现。
    const pos = positional(args);
    targets.push(...pos.slice(1));
    if (targets.length === 0) {
      for (const arg of args) if (arg.startsWith('/') || /^[A-Za-z]:/.test(arg)) targets.push(arg);
    }
    return targets;
  }
  if (commandWord === 'ls') {
    targets.push(...positional(args));
    return targets;
  }
  if (commandWord === 'dir') {
    // Windows cmd：dir [path] 或 dir /s [path]——列主目录/根同样受限。
    targets.push(...positional(args).filter((arg) => !/^[A-Za-z]:$/.test(arg) || isBroadSearchRoot(arg)));
    return targets;
  }
  if (commandWord === 'tree') {
    // tree 默认递归；第一个位置参数是起点，没给就是当前目录（交给调用方判断）。
    targets.push(...positional(args).slice(0, 1));
    return targets;
  }
  if (commandWord === 'cd' || commandWord === 'pushd') {
    // `cd ~ && ls`：ls 没有显式目标，真正扩大范围的是 cd 本身。Windows 的
    // `cd /d C:\Users\me` 带一个 /d 旗标，不能被当成目标。
    targets.push(...positional(args.filter((arg) => !/^\/d$/i.test(arg))).slice(0, 1));
    return targets;
  }
  if (commandWord === 'where' || commandWord === 'where.exe') {
    // where /r <dir> <pattern> 是递归搜索；不加 /r 只查 PATH，不算扫目录。
    const idx = args.findIndex((arg) => arg.toLowerCase() === '/r');
    if (idx < 0) return [];
    if (args[idx + 1]) targets.push(args[idx + 1]!);
    return targets;
  }
  if (['get-childitem', 'gci', 'getchilditem'].includes(commandWord)) {
    const explicit = valuesAfterFlag('-path');
    targets.push(...(explicit.length > 0 ? explicit : positional(args)));
    return targets;
  }
  return [];
}

const LISTING_TOOLS = new Set(['list_files', 'glob_files', 'find_files', 'search_files', 'code_searcher']);

/** 包一层再执行的内层命令：`bash -c '…'`、`cmd /c "…"`、`powershell -Command …`。
 *  2026-12-26 探针：直接扫家目录被拦后，模型把同一条命令塞进 shell 包装器就绕过了。 */
const SHELL_WRAPPER = /^(?:bash|sh|zsh|dash|ksh|fish|cmd|cmd\.exe|powershell|powershell\.exe|pwsh)$/i;
/** 包装器里「后面跟一段命令文本」的旗标：-c、-lc、/c、-Command。 */
const SHELL_INLINE_FLAG = /^(?:-[A-Za-z]*c|-command|\/c)$/i;

/** 把一个命令行段展开为可能执行的命令（含包装器内层与子壳），最多 2 层。 */
function expandSegment(segment: string, depth = 0): string[] {
  const out = [segment];
  let s = segment.trim();
  while (s.startsWith('(') && s.endsWith(')')) s = s.slice(1, -1).trim();
  if (s !== segment.trim()) out.push(s);
  if (depth >= 2) return out;
  const tokens = tokensOf(s);
  const start = skipLaunchPrefix(tokens);
  const word = (tokens[start] ?? '').replace(/\\/g, '/').split('/').pop() ?? '';
  if (!SHELL_WRAPPER.test(word)) return out;
  const flagIdx = tokens.findIndex((token, index) => index > start && SHELL_INLINE_FLAG.test(token));
  if (flagIdx < 0) return out;
  const inner = tokens.slice(flagIdx + 1).join(' ');
  if (!inner) return out;
  for (const piece of inner.split(/\s*(?:&&|\|\||;|\n)\s*/)) {
    if (!piece.trim()) continue;
    out.push(...expandSegment(piece.trim(), depth + 1));
  }
  return out;
}

function refusalMessage(target: string, workspaceDir?: string): string {
  const ws = workspaceDir ? `\`${workspaceDir}\`` : 'this session\'s workspace';
  return `Refused: searching the whole home directory or filesystem root (\`${target}\`) wastes time and tokens and this session's workspace is ${ws}. Do not scan the home directory or list directories above the workspace. If the project folder is not selected, ask the user to pick the workspace or give its path; otherwise search only inside the workspace.`;
}

export function judgeBroadSearch(
  toolName: string,
  rawArgs: string | undefined,
  workspaceDir?: string,
): BroadSearchDecision {
  const base = toolName.includes('__') ? toolName.slice(toolName.lastIndexOf('__') + 2) : toolName;
  if (!rawArgs) return { refuse: false, message: '' };
  let parsed: Record<string, unknown>;
  try {
    const value = JSON.parse(rawArgs) as unknown;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { refuse: false, message: '' };
    parsed = value as Record<string, unknown>;
  } catch {
    return { refuse: false, message: '' };
  }
  if (LISTING_TOOLS.has(base)) {
    const path = typeof parsed.path === 'string' ? parsed.path : typeof parsed.root === 'string' ? parsed.root : '';
    if (path && isBroadSearchRoot(path, workspaceDir) && !pathInsideDir(path, workspaceDir)) {
      return { refuse: true, message: refusalMessage(path, workspaceDir) };
    }
    return { refuse: false, message: '' };
  }
  if (base !== 'execute_command' || typeof parsed.command !== 'string') return { refuse: false, message: '' };
  const command = parsed.command;
  if (!command.trim()) return { refuse: false, message: '' };
  // heredoc 正文里的示例命令不算真正执行。
  const head = command.replace(/<<-?\s*['"]?[A-Za-z_][A-Za-z0-9_]*['"]?[\s\S]*?\n[A-Za-z_][A-Za-z0-9_]*\s*$/g, '');
  for (const piece of head.split(/\s*(?:&&|\|\||;|\n)\s*/)) {
    const segment = piece.trim();
    if (!segment) continue;
    for (const expanded of expandSegment(segment)) {
      for (const target of searchTargets(expanded)) {
        if (!isBroadSearchRoot(target, workspaceDir)) continue;
        if (pathInsideDir(target, workspaceDir)) continue;
        return { refuse: true, message: refusalMessage(target, workspaceDir) };
      }
    }
  }
  return { refuse: false, message: '' };
}
